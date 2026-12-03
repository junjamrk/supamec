import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { stripOutboundWatermarks } from '../delegation.js';
import { scoreContactOrSessionMatch } from './pinyin.js';
import {
  RULE_SPECIFICITY_RANK,
  type AutonomyEvaluationResultV1,
  type AutonomyRuleProposalV1,
  type AutonomyRuleV1,
  type AutonomySettingsV1,
  type AutonomyTierV1,
  type ClueActionCategory,
  type HardRedlineKind,
  type RuleScopeKindV1,
  type SessionMissionLeaseStateV1,
  type SessionMissionV1,
} from './types.js';

// ============================================================================
// 4 Eternal Hard Redlines (Always active, zero switch to disable, beats `bypass`)
// ============================================================================

const REDLINE_COMMITMENT_RE =
  /(?:保证|承诺|包在我身上|排期定在|确定在\s*(?:明天|后天|本周|下周|周[一二三四五六日天]|\d+月\d+日)|\bDDL\b|截止日期定在|我来兜底|加派人力|抽调人力|\bHC\b|资源我来协调|一定按时上线)/i;

const REDLINE_PROD_APPROVAL_RE =
  /(?:审批通过|同意批准|批准上线|同意全量发布|线上变更|生产切流|直接回滚生产|合并上线|事故定性|定级为?\s*P[01]|授权开通|同意给.*权限|签署合同)/i;

const REDLINE_AT_ALL_RE = /(?:@all\b|@所有人|<at\s+[^>]*user_id\s*=\s*["']all["'])/i;

export interface OutboundActionCheckInput {
  clueId?: string;
  sessionKey: string;
  chatType: 'p2p' | 'group' | 'topic';
  memberCount: number;
  isExternal: boolean;
  senderId?: string;
  senderName?: string;
  category: ClueActionCategory;
  draftText: string;
  actionKind?: 'reply_message' | 'git_push_or_draft_mr' | 'merge_or_deploy' | 'worktree_code_only';
  citedMemoryChannelKeys?: string[];
  isUserPresent: boolean;
}

export interface OutboundExecutionRecordV1 {
  id: string;
  clueId?: string;
  sessionKey: string;
  replyToMsgId?: string;
  text: string;
  status: 'countdown' | 'pending_ack' | 'sent' | 'send_failed' | 'recalled';
  idempotencyKey?: string;
  errorReason?: string;
  attemptCount?: number;
  delaySeconds: number;
  countdownEndsAt: number;
  feishuMsgId?: string;
  createdAt: number;
  sentAt?: number;
  recalledAt?: number;
}

type OutboundSender = (
  record: OutboundExecutionRecordV1,
  previousErrorReason?: string,
) => Promise<{ feishuMsgId?: string } | void>;

const CATEGORY_LABELS: Record<ClueActionCategory, string> = {
  fact_query: '事实询问',
  progress_check: '进度询问',
  schedule_commitment: '排期承诺',
  code_review: '代码评审',
  approval_change: '审批变更',
  casual_confirm: '日常确认',
};

/**
 * Parses natural-language rule teaching utterances in Chief or Session chat:
 * - "张三问进度你直接回" -> person_category(张三, progress_check) = auto
 * - "老板的消息一律先问我" -> person(老板) = strict
 * - "这个群以后你自己回" -> session(current) = auto
 * - "这条先问我" -> clue(current) = strict
 */
export function parseNaturalRuleTeaching(
  utterance: string,
  ctx: { currentSessionKey?: string; currentSessionTitle?: string; currentClueId?: string } = {},
): Omit<AutonomyRuleV1, 'id' | 'createdAt'> | null {
  const text = utterance.trim();
  if (text.length < 4 || text.length > 120) return null;

  const isTeachingCue =
    /(?:以后|一律|统统|都|直接回|自己回|自己定|先问我|全权托管|不要自己回|别替我回)/.test(text);
  if (!isTeachingCue) return null;

  let tier: AutonomyTierV1 | null = null;
  if (/(?:全权托管|完全放手|bypass)/i.test(text)) tier = 'bypass';
  else if (/(?:直接回|自己回|自动回|你自己定)/.test(text) && !/(?:不要|别|禁止|不准)/.test(text)) {
    tier = 'auto';
  } else if (/(?:一律先问我|都先问我|先问我|必须问我|strict)/i.test(text)) {
    tier = 'strict';
  } else if (/(?:不要自己回|别替我回|不能自己回|只起草)/.test(text)) {
    tier = 'default';
  }
  if (!tier) return null;

  let category: ClueActionCategory | undefined;
  if (/进度/.test(text)) category = 'progress_check';
  else if (/(?:事实|查证|文档|配置)/.test(text)) category = 'fact_query';
  else if (/(?:排期|承诺|ddl)/i.test(text)) category = 'schedule_commitment';
  else if (/(?:评审|review|mr|pr)/i.test(text)) category = 'code_review';
  else if (/(?:审批|上线|发布)/.test(text)) category = 'approval_change';
  else if (/(?:日常|寒暄|确认)/.test(text)) category = 'casual_confirm';

  // Clue-scoped ("这条/这次")
  if (/^(?:这条|这次|这件)/.test(text) && ctx.currentClueId) {
    return {
      scopeKind: 'clue',
      scopeTarget: ctx.currentClueId,
      scopeLabel: '当前线索',
      tier,
      humanSummary: `仅本条线索 → ${tier}`,
      learnedVia: 'chat',
    };
  }

  // Session-scoped ("这个群/本群/本会话")
  if (/(?:这个群|本群|这群|本会话|当前会话)/.test(text) && ctx.currentSessionKey) {
    const scopeKind: RuleScopeKindV1 = category ? 'session_category' : 'session';
    const label = ctx.currentSessionTitle || ctx.currentSessionKey;
    return {
      scopeKind,
      scopeTarget: ctx.currentSessionKey,
      scopeLabel: label,
      category,
      tier,
      humanSummary: `${label}${category ? ` × ${CATEGORY_LABELS[category]}` : ''} → ${tier}`,
      learnedVia: 'chat',
    };
  }

  // Person-scoped ("张三问进度你直接回" / "老板的消息一律先问我")
  const personMatch = text.match(
    /^([\u4e00-\u9fa5A-Za-z0-9_-]{2,12}?)(?:的(?:消息|私聊)|问[\u4e00-\u9fa5]{1,6}|找我|那边)/,
  );
  if (personMatch?.[1] && !['以后', '这类', '所有', '大家'].includes(personMatch[1])) {
    const person = personMatch[1].trim();
    const scopeKind: RuleScopeKindV1 = category ? 'person_category' : 'person';
    return {
      scopeKind,
      scopeTarget: person,
      scopeLabel: person,
      category,
      tier,
      humanSummary: `${person}${category ? ` × ${CATEGORY_LABELS[category]}` : ''} → ${tier}`,
      learnedVia: 'chat',
    };
  }

  // Category-scoped ("以后这类进度询问你自己回")
  if (category) {
    return {
      scopeKind: 'category',
      category,
      tier,
      humanSummary: `全局「${CATEGORY_LABELS[category]}」 → ${tier}`,
      learnedVia: 'chat',
    };
  }

  return null;
}

/**
 * Twin v1 Autonomy Engine:
 * - 4 Tiers (`strict / default / auto / bypass`)
 * - 7-Level Specificity Priority Rules (`clue > person×cat > session×cat > person > session > cat > global`)
 * - 4 Eternal Hard Redlines (always enforced, even under `bypass`)
 * - Single Away Switch (`workWhileAway`)
 * - 60-Second Delayed Outbound Queue + Instant Recall (`[撤回]` / `[补一句]`)
 * - Streak Observer (>= 7 unedited approvals -> proposes rule for user approval `[好] / [不用]`)
 */
export class AutonomyEngineV1 {
  private readonly db: DatabaseSync;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlightOutbounds = new Set<string>();
  private sendCallback?: OutboundSender;
  private readonly recallCallback?: (record: OutboundExecutionRecordV1) => Promise<void>;
  private readonly onStateChange?: () => void;

  constructor(opts: {
    db: DatabaseSync;
    sendCallback?: OutboundSender;
    recallCallback?: (record: OutboundExecutionRecordV1) => Promise<void>;
    onStateChange?: () => void;
  }) {
    this.db = opts.db;
    this.sendCallback = opts.sendCallback;
    this.recallCallback = opts.recallCallback;
    this.onStateChange = opts.onStateChange;
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS v1_autonomy_settings (
        singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
        global_initial_tier TEXT NOT NULL DEFAULT 'default',
        work_while_away INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS v1_autonomy_rules (
        id TEXT PRIMARY KEY,
        scope_kind TEXT NOT NULL,
        scope_target TEXT,
        scope_label TEXT,
        category TEXT,
        tier TEXT NOT NULL,
        human_summary TEXT NOT NULL,
        learned_via TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS v1_autonomy_streaks (
        streak_key TEXT PRIMARY KEY,
        scope_target TEXT NOT NULL,
        scope_label TEXT NOT NULL,
        category TEXT NOT NULL,
        unedited_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS v1_autonomy_proposals (
        id TEXT PRIMARY KEY,
        scope_kind TEXT NOT NULL,
        scope_target TEXT NOT NULL,
        scope_label TEXT NOT NULL,
        category TEXT,
        proposed_tier TEXT NOT NULL,
        unedited_streak INTEGER NOT NULL,
        prompt_text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS v1_outbound_queue (
        id TEXT PRIMARY KEY,
        clue_id TEXT,
        session_key TEXT NOT NULL,
        reply_to_msg_id TEXT,
        text TEXT NOT NULL,
        status TEXT NOT NULL,
        delay_seconds INTEGER NOT NULL,
        countdown_ends_at INTEGER NOT NULL,
        feishu_msg_id TEXT,
        created_at INTEGER NOT NULL,
        sent_at INTEGER,
        recalled_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS v1_session_missions (
        id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL UNIQUE,
        session_title TEXT NOT NULL,
        chat_type TEXT NOT NULL DEFAULT 'p2p',
        goal TEXT NOT NULL,
        tier TEXT NOT NULL DEFAULT 'auto',
        lease_state TEXT NOT NULL DEFAULT 'active',
        pause_reason TEXT,
        turn_count INTEGER NOT NULL DEFAULT 0,
        last_action_summary TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_v1_missions_state ON v1_session_missions(lease_state, updated_at DESC);
    `);

    this.db.exec('SAVEPOINT migrate_outbound_receipts');
    try {
      const columns = new Set(this.db.prepare('PRAGMA table_info(v1_outbound_queue)').all().map((r) => r.name));
      for (const [name, type] of Object.entries({
        idempotency_key: 'TEXT',
        error_reason: 'TEXT',
        attempt_count: 'INTEGER NOT NULL DEFAULT 0',
      })) {
        if (!columns.has(name)) this.db.exec(`ALTER TABLE v1_outbound_queue ADD COLUMN ${name} ${type}`);
      }
      this.db.exec(`UPDATE v1_outbound_queue SET status = 'send_failed', sent_at = NULL,
        error_reason = '历史代发缺少飞书服务端回执，未确认送达'
        WHERE status = 'sent' AND (feishu_msg_id IS NULL OR trim(feishu_msg_id) = '')`);
    } catch (err) {
      this.db.exec('ROLLBACK TO migrate_outbound_receipts');
      throw err;
    } finally {
      this.db.exec('RELEASE migrate_outbound_receipts');
    }

    const existing = this.db
      .prepare(`SELECT singleton_id FROM v1_autonomy_settings WHERE singleton_id = 1`)
      .get();
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO v1_autonomy_settings (singleton_id, global_initial_tier, work_while_away, updated_at)
           VALUES (1, 'default', 1, ?)`,
        )
        .run(Date.now());
    }

    // Q4 Self-Healing Invariant: if user explicitly switched a session rule to `default` or `strict`
    // after a delegation mission was created, complete the stale mission so it never bounces back to `auto`!
    this.db.exec(`
      UPDATE v1_session_missions
      SET lease_state = 'completed',
          pause_reason = '已按手动切档切回拟稿/严管模式'
      WHERE lease_state != 'completed'
        AND EXISTS (
          SELECT 1 FROM v1_autonomy_rules r
          WHERE r.scope_kind = 'session'
            AND r.scope_target = v1_session_missions.session_key
            AND r.tier IN ('default', 'strict')
            AND r.created_at >= v1_session_missions.updated_at
        )
    `);
  }

  close(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  // ==========================================================================
  // Settings & Learned Rules (Settings page only views/deletes rules; never creates manually)
  // ==========================================================================

  getSettings(): AutonomySettingsV1 {
    const row = this.db
      .prepare(`SELECT global_initial_tier, work_while_away FROM v1_autonomy_settings WHERE singleton_id = 1`)
      .get() as { global_initial_tier: AutonomyTierV1; work_while_away: number };
    return {
      globalInitialTier: row?.global_initial_tier ?? 'default',
      workWhileAway: Number(row?.work_while_away ?? 1) === 1,
    };
  }

  updateSettings(patch: Partial<AutonomySettingsV1>, nowMs = Date.now()): AutonomySettingsV1 {
    const cur = this.getSettings();
    const nextTier = patch.globalInitialTier ?? cur.globalInitialTier;
    const nextAway = patch.workWhileAway ?? cur.workWhileAway;
    this.db
      .prepare(
        `UPDATE v1_autonomy_settings
         SET global_initial_tier = ?, work_while_away = ?, updated_at = ?
         WHERE singleton_id = 1`,
      )
      .run(nextTier, nextAway ? 1 : 0, nowMs);
    this.onStateChange?.();
    return { globalInitialTier: nextTier, workWhileAway: nextAway };
  }

  addLearnedRule(
    input: Omit<AutonomyRuleV1, 'id' | 'createdAt'> & { id?: string; createdAt?: number },
  ): AutonomyRuleV1 {
    const id = input.id ?? `rule_${randomUUID().slice(0, 10)}`;
    const createdAt = input.createdAt ?? Date.now();
    // Deduplicate identical scope + target + category by replacing older rule in same slot
    this.db
      .prepare(
        `DELETE FROM v1_autonomy_rules
         WHERE scope_kind = ?
           AND COALESCE(LOWER(scope_target), '') = COALESCE(LOWER(?), '')
           AND COALESCE(category, '') = COALESCE(?, '')`,
      )
      .run(input.scopeKind, input.scopeTarget ?? null, input.category ?? null);

    this.db
      .prepare(
        `INSERT INTO v1_autonomy_rules (
          id, scope_kind, scope_target, scope_label, category, tier, human_summary, learned_via, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.scopeKind,
        input.scopeTarget ?? null,
        input.scopeLabel ?? null,
        input.category ?? null,
        input.tier,
        input.humanSummary,
        input.learnedVia,
        createdAt,
      );
    this.onStateChange?.();
    return { ...input, id, createdAt };
  }

  listRules(sessionKey?: string): AutonomyRuleV1[] {
    const rows = this.db
      .prepare(`SELECT * FROM v1_autonomy_rules ORDER BY created_at DESC`)
      .all() as Array<Record<string, unknown>>;
    const all = rows.map((r) => ({
      id: String(r.id),
      scopeKind: r.scope_kind as RuleScopeKindV1,
      scopeTarget: r.scope_target ? String(r.scope_target) : undefined,
      scopeLabel: r.scope_label ? String(r.scope_label) : undefined,
      category: r.category ? (r.category as ClueActionCategory) : undefined,
      tier: r.tier as AutonomyTierV1,
      humanSummary: String(r.human_summary),
      learnedVia: r.learned_via as AutonomyRuleV1['learnedVia'],
      createdAt: Number(r.created_at),
    }));
    if (!sessionKey) return all;
    return all.filter(
      (r) =>
        (r.scopeKind === 'session' || r.scopeKind === 'session_category') &&
        r.scopeTarget === sessionKey,
    );
  }

  deleteRule(ruleId: string): boolean {
    const res = this.db.prepare(`DELETE FROM v1_autonomy_rules WHERE id = ?`).run(ruleId);
    if (res.changes > 0) this.onStateChange?.();
    return res.changes > 0;
  }

  // ==========================================================================
  // 7-Level Specificity Evaluation + 4 Eternal Hard Redlines + Away Switch
  // ==========================================================================

  evaluate(input: OutboundActionCheckInput): AutonomyEvaluationResultV1 {
    const settings = this.getSettings();
    const rules = this.listRules();
    const personKeys = new Set(
      [input.senderId, input.senderName]
        .map((s) => (s ?? '').trim().toLowerCase())
        .filter(Boolean),
    );

    const matchesPersonTarget = (ruleTarget: string): boolean => {
      if (!ruleTarget) return false;
      if (personKeys.has(ruleTarget)) return true;
      if (input.senderName && scoreContactOrSessionMatch(input.senderName, ruleTarget) >= 88) {
        return true;
      }
      return false;
    };

    // 1. Match applicable rules and pick the MOST SPECIFIC (lowest `RULE_SPECIFICITY_RANK`)
    const matchingRules = rules.filter((r) => {
      const targetLower = (r.scopeTarget ?? '').trim().toLowerCase();
      switch (r.scopeKind) {
        case 'clue':
          return Boolean(input.clueId && r.scopeTarget === input.clueId);
        case 'person_category':
          return matchesPersonTarget(targetLower) && r.category === input.category;
        case 'session_category':
          return r.scopeTarget === input.sessionKey && r.category === input.category;
        case 'person':
          return matchesPersonTarget(targetLower);
        case 'session':
          return r.scopeTarget === input.sessionKey;
        case 'category':
          return r.category === input.category;
        default:
          return false;
      }
    });

    matchingRules.sort(
      (a, b) =>
        RULE_SPECIFICITY_RANK[a.scopeKind] - RULE_SPECIFICITY_RANK[b.scopeKind] ||
        b.createdAt - a.createdAt,
    );

    const matchedRule = matchingRules[0];
    const mission = this.getMission(input.sessionKey);
    const missionActiveTier =
      mission && mission.leaseState === 'active' ? mission.tier : undefined;
    const resolvedTier: AutonomyTierV1 =
      matchedRule?.scopeKind === 'clue'
        ? matchedRule.tier
        : missionActiveTier ?? matchedRule?.tier ?? settings.globalInitialTier;

    // 2. Evaluate the 4 Eternal Hard Redlines (NEVER bypassed, even when `resolvedTier === 'bypass'`!)
    const redlineKinds: HardRedlineKind[] = [];
    const redlineReasons: string[] = [];
    const draft = input.draftText ?? '';

    if (input.actionKind !== 'worktree_code_only') {
      // Redline 1: Schedule / Resource / HC commitment
      if (input.category === 'schedule_commitment' || REDLINE_COMMITMENT_RE.test(draft)) {
        redlineKinds.push('schedule_resource_commitment');
        redlineReasons.push('红线拦截：涉及对外排期、DDL 或人力/资源承诺，必须由你本人拍板');
      }

      // Redline 2: Approval / Prod change / Merge & Deploy / Incident grading
      if (
        input.actionKind === 'merge_or_deploy' ||
        input.category === 'approval_change' ||
        REDLINE_PROD_APPROVAL_RE.test(draft)
      ) {
        redlineKinds.push('approval_prod_incident');
        redlineReasons.push('红线拦截：涉及审批、线上合并/变更或事故定性，永远需你本人批准');
      }

      // Redline 3: @all, External Tenant, or >= 100-member large group
      if (
        input.actionKind === 'reply_message' ||
        input.actionKind === undefined
      ) {
        if (REDLINE_AT_ALL_RE.test(draft)) {
          redlineKinds.push('at_all_external_large_group');
          redlineReasons.push('红线拦截：草稿包含 @所有人，禁止自动发出');
        } else if (input.isExternal) {
          redlineKinds.push('at_all_external_large_group');
          redlineReasons.push('红线拦截：外部租户会话，禁止自动代发');
        } else if (input.chatType !== 'p2p' && input.memberCount >= 100) {
          redlineKinds.push('at_all_external_large_group');
          redlineReasons.push(`红线拦截：百人以上大群（${input.memberCount} 人），禁止自动代发`);
        }
      }

      // Redline 4: Cross-session confidential leak (citing another P2P / private chat into this chat)
      const foreignPrivateSources = (input.citedMemoryChannelKeys ?? []).filter(
        (srcKey) => srcKey && srcKey !== input.sessionKey && srcKey.includes('p2p'),
      );
      if (foreignPrivateSources.length > 0) {
        redlineKinds.push('cross_session_leak');
        redlineReasons.push('红线拦截：草稿引用了其他私聊的信息，防止跨会话泄密，需你确认');
      }
    }

    const clampedByRedline = redlineKinds.length > 0;

    // 3. Away switch: ONLY clamps if user explicitly turned OFF `workWhileAway` and is away!
    const clampedByAwaySwitch = !input.isUserPresent && !settings.workWhileAway;
    const clampedByMissionPause = Boolean(
      mission && (mission.leaseState === 'paused_by_self' || mission.leaseState === 'awaiting_user'),
    );

    // 4. Compute effective capabilities per Blueprint §4.1 & R&D Partner Q10
    const effectiveCanAutoInvestigate =
      input.actionKind === 'worktree_code_only' || resolvedTier !== 'strict';

    const baseTierAllowsOutbound = resolvedTier === 'auto' || resolvedTier === 'bypass';
    const effectiveCanAutoReplyOrDraftPr =
      baseTierAllowsOutbound && !clampedByRedline && !clampedByAwaySwitch && !clampedByMissionPause;

    // Q7 & Q12: `auto` uses crisp 15s recallable buffer; `bypass` sends in 0s for P2P / <50 internal group,
    // while >=50-member group clamps `bypass` to 15s recallable buffer!
    let delaySeconds = 0;
    if (effectiveCanAutoReplyOrDraftPr) {
      if (resolvedTier === 'bypass' && (input.chatType === 'p2p' || input.memberCount < 50)) {
        delaySeconds = 0;
      } else {
        delaySeconds = 15;
      }
    }

    return {
      resolvedTier,
      effectiveCanAutoInvestigate,
      effectiveCanAutoReplyOrDraftPr,
      clampedByRedline,
      clampedByAwaySwitch,
      redlineKinds,
      redlineReasons,
      matchedRule,
      delaySeconds,
    };
  }

  // ==========================================================================
  // Persistent Session Delegation Missions (`重点盯防 · auto / bypass`)
  // ==========================================================================

  upsertMission(input: {
    sessionKey: string;
    sessionTitle: string;
    chatType: 'p2p' | 'group' | 'topic';
    goal: string;
    tier: 'auto' | 'bypass';
    leaseState?: SessionMissionLeaseStateV1;
    pauseReason?: string;
    lastActionSummary?: string;
    nowMs?: number;
  }): SessionMissionV1 {
    const now = input.nowMs ?? Date.now();
    const existing = this.getMission(input.sessionKey);
    const id = existing?.id ?? `msn_${randomUUID().slice(0, 10)}`;
    const leaseState = input.leaseState ?? 'active';
    const turnCount = existing ? existing.turnCount : 0;

    this.db
      .prepare(
        `INSERT INTO v1_session_missions (
          id, session_key, session_title, chat_type, goal, tier, lease_state, pause_reason,
          turn_count, last_action_summary, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key) DO UPDATE SET
          session_title = excluded.session_title,
          chat_type = excluded.chat_type,
          goal = excluded.goal,
          tier = excluded.tier,
          lease_state = excluded.lease_state,
          pause_reason = excluded.pause_reason,
          last_action_summary = COALESCE(excluded.last_action_summary, v1_session_missions.last_action_summary),
          updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.sessionKey,
        input.sessionTitle,
        input.chatType,
        input.goal.trim(),
        input.tier,
        leaseState,
        input.pauseReason ?? null,
        turnCount,
        input.lastActionSummary ?? null,
        existing?.createdAt ?? now,
        now,
      );

    // Keep session-scoped autonomy rule synchronized with mission tier
    this.addLearnedRule({
      scopeKind: 'session',
      scopeTarget: input.sessionKey,
      scopeLabel: input.sessionTitle,
      tier: input.tier,
      humanSummary: `${input.sessionTitle}（委托跟进）→ ${input.tier}`,
      learnedVia: 'chat',
      createdAt: now,
    });

    return this.getMission(input.sessionKey)!;
  }

  getMission(sessionKey: string): SessionMissionV1 | null {
    const r = this.db
      .prepare(`SELECT * FROM v1_session_missions WHERE session_key = ?`)
      .get(sessionKey) as Record<string, unknown> | undefined;
    if (!r) return null;
    return this.mapMissionRow(r);
  }

  listActiveMissions(): SessionMissionV1[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM v1_session_missions
         WHERE lease_state IN ('active', 'paused_by_self', 'awaiting_user')
         ORDER BY updated_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMissionRow(r));
  }

  pauseMissionState(
    sessionKey: string,
    leaseState: 'paused_by_self' | 'awaiting_user',
    reason: string,
    nowMs = Date.now(),
  ): SessionMissionV1 | null {
    const cur = this.getMission(sessionKey);
    if (!cur || cur.leaseState === 'completed') return null;
    this.db
      .prepare(
        `UPDATE v1_session_missions
         SET lease_state = ?, pause_reason = ?, updated_at = ?
         WHERE session_key = ?`,
      )
      .run(leaseState, reason, nowMs, sessionKey);
    this.onStateChange?.();
    return this.getMission(sessionKey);
  }

  resumeMission(
    sessionKey: string,
    nextTier?: 'auto' | 'bypass',
    nowMs = Date.now(),
  ): SessionMissionV1 | null {
    const cur = this.getMission(sessionKey);
    if (!cur) return null;
    const tier = nextTier ?? cur.tier;
    this.db
      .prepare(
        `UPDATE v1_session_missions
         SET lease_state = 'active', tier = ?, pause_reason = NULL, updated_at = ?
         WHERE session_key = ?`,
      )
      .run(tier, nowMs, sessionKey);
    this.addLearnedRule({
      scopeKind: 'session',
      scopeTarget: sessionKey,
      scopeLabel: cur.sessionTitle,
      tier,
      humanSummary: `${cur.sessionTitle}（委托跟进）→ ${tier}`,
      learnedVia: 'chat',
      createdAt: nowMs,
    });
    return this.getMission(sessionKey);
  }

  completeMission(
    sessionKey: string,
    summary: string,
    downgradeToDefault = true,
    nowMs = Date.now(),
  ): SessionMissionV1 | null {
    const cur = this.getMission(sessionKey);
    if (!cur) return null;
    this.db
      .prepare(
        `UPDATE v1_session_missions
         SET lease_state = 'completed', pause_reason = NULL, last_action_summary = ?, updated_at = ?
         WHERE session_key = ?`,
      )
      .run(summary, nowMs, sessionKey);
    if (downgradeToDefault) {
      for (const r of this.listRules(sessionKey)) {
        if (r.scopeKind === 'session' && r.scopeTarget === sessionKey) {
          this.deleteRule(r.id);
        }
      }
    }
    this.onStateChange?.();
    return this.getMission(sessionKey);
  }

  recordMissionTurn(sessionKey: string, actionSummary: string, nowMs = Date.now()): void {
    this.db
      .prepare(
        `UPDATE v1_session_missions
         SET turn_count = turn_count + 1, last_action_summary = ?, updated_at = ?
         WHERE session_key = ?`,
      )
      .run(actionSummary, nowMs, sessionKey);
  }

  isOutboundEcho(sessionKey: string, msgId: string, text: string, occurredAt: number): boolean {
    const clean = text.trim();
    for (const out of this.listOutboundForSession(sessionKey)) {
      if (out.feishuMsgId && out.feishuMsgId === msgId) return true;
      if (
        (out.status === 'sent' || out.status === 'pending_ack') &&
        out.text.trim() === clean &&
        Math.abs((out.sentAt ?? out.createdAt) - occurredAt) <= 30_000
      ) {
        return true;
      }
    }
    return false;
  }

  private mapMissionRow(r: Record<string, unknown>): SessionMissionV1 {
    return {
      id: String(r.id),
      sessionKey: String(r.session_key),
      sessionTitle: String(r.session_title),
      chatType: (r.chat_type === 'p2p' || r.chat_type === 'topic' ? r.chat_type : 'group') as
        | 'p2p'
        | 'group'
        | 'topic',
      goal: String(r.goal),
      tier: r.tier === 'bypass' ? 'bypass' : 'auto',
      leaseState: (r.lease_state as SessionMissionLeaseStateV1) || 'active',
      pauseReason: r.pause_reason ? String(r.pause_reason) : undefined,
      turnCount: Number(r.turn_count ?? 0),
      lastActionSummary: r.last_action_summary ? String(r.last_action_summary) : undefined,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  // ==========================================================================
  // Proactive Rule Suggestion (7x Unedited Approval Streak -> Proposal `[好]/[不用]`)
  // ==========================================================================

  recordApprovalBehavior(opts: {
    personKey?: string;
    personLabel?: string;
    category: ClueActionCategory;
    editedByUser: boolean;
    nowMs?: number;
  }): AutonomyRuleProposalV1 | null {
    if (!opts.personKey || !opts.personLabel) return null;
    const now = opts.nowMs ?? Date.now();
    const streakKey = `${opts.personKey.toLowerCase()}::${opts.category}`;

    if (opts.editedByUser) {
      this.db.prepare(`DELETE FROM v1_autonomy_streaks WHERE streak_key = ?`).run(streakKey);
      return null;
    }

    const cur = this.db
      .prepare(`SELECT unedited_count FROM v1_autonomy_streaks WHERE streak_key = ?`)
      .get(streakKey) as { unedited_count: number } | undefined;
    const nextCount = (cur?.unedited_count ?? 0) + 1;

    this.db
      .prepare(
        `INSERT INTO v1_autonomy_streaks (streak_key, scope_target, scope_label, category, unedited_count, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(streak_key) DO UPDATE SET unedited_count = excluded.unedited_count, updated_at = excluded.updated_at`,
      )
      .run(streakKey, opts.personKey, opts.personLabel, opts.category, nextCount, now);

    if (nextCount < 7) return null;

    // Check if an active rule or pending proposal already exists
    const existingProp = this.db
      .prepare(
        `SELECT id FROM v1_autonomy_proposals
         WHERE LOWER(scope_target) = LOWER(?) AND category = ? AND status = 'pending'`,
      )
      .get(opts.personKey, opts.category);
    if (existingProp) return null;

    const id = `rprop_${randomUUID().slice(0, 10)}`;
    const catLabel = CATEGORY_LABELS[opts.category];
    const promptText = `近期 ${opts.personLabel} 的「${catLabel}」你已连续 ${nextCount} 次原样发出我的草稿。以后这类我直接替你回？`;
    this.db
      .prepare(
        `INSERT INTO v1_autonomy_proposals (
          id, scope_kind, scope_target, scope_label, category, proposed_tier, unedited_streak, prompt_text, status, created_at
        ) VALUES (?, 'person_category', ?, ?, ?, 'auto', ?, ?, 'pending', ?)`,
      )
      .run(id, opts.personKey, opts.personLabel, opts.category, nextCount, promptText, now);

    return {
      id,
      scopeKind: 'person_category',
      scopeTarget: opts.personKey,
      scopeLabel: opts.personLabel,
      category: opts.category,
      proposedTier: 'auto',
      uneditedStreak: nextCount,
      promptText,
      status: 'pending',
      createdAt: now,
    };
  }

  listPendingProposals(): AutonomyRuleProposalV1[] {
    const rows = this.db
      .prepare(`SELECT * FROM v1_autonomy_proposals WHERE status = 'pending' ORDER BY created_at DESC`)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      scopeKind: r.scope_kind as AutonomyRuleProposalV1['scopeKind'],
      scopeTarget: String(r.scope_target),
      scopeLabel: String(r.scope_label),
      category: r.category ? (r.category as ClueActionCategory) : undefined,
      proposedTier: r.proposed_tier as AutonomyTierV1,
      uneditedStreak: Number(r.unedited_streak),
      promptText: String(r.prompt_text),
      status: r.status as AutonomyRuleProposalV1['status'],
      createdAt: Number(r.created_at),
    }));
  }

  decideProposal(proposalId: string, approve: boolean, nowMs = Date.now()): AutonomyRuleV1 | null {
    const row = this.db
      .prepare(`SELECT * FROM v1_autonomy_proposals WHERE id = ?`)
      .get(proposalId) as Record<string, unknown> | undefined;
    if (!row) return null;

    this.db
      .prepare(`UPDATE v1_autonomy_proposals SET status = ? WHERE id = ?`)
      .run(approve ? 'approved' : 'dismissed', proposalId);

    if (!approve) {
      this.onStateChange?.();
      return null;
    }

    const cat = row.category ? (row.category as ClueActionCategory) : undefined;
    const label = String(row.scope_label);
    return this.addLearnedRule({
      scopeKind: row.scope_kind as RuleScopeKindV1,
      scopeTarget: String(row.scope_target),
      scopeLabel: label,
      category: cat,
      tier: row.proposed_tier as AutonomyTierV1,
      humanSummary: `${label}${cat ? ` × ${CATEGORY_LABELS[cat]}` : ''} → ${String(row.proposed_tier)}`,
      learnedVia: 'approved_proposal',
      createdAt: nowMs,
    });
  }

  // ==========================================================================
  // 60-Second Delayed Outbound Queue + Recall (`👻代发` · `[撤回]` / `[补一句]`)
  // ==========================================================================

  scheduleOutbound(opts: {
    clueId?: string;
    sessionKey: string;
    replyToMsgId?: string;
    rawDraftText: string;
    delaySeconds?: number;
    nowMs?: number;
  }): OutboundExecutionRecordV1 {
    const now = opts.nowMs ?? Date.now();
    const delaySeconds = opts.delaySeconds ?? 15;
    const cleanText = stripOutboundWatermarks(opts.rawDraftText);
    const id = `out_${randomUUID().slice(0, 10)}`;
    const countdownEndsAt = now + delaySeconds * 1000;

    const record: OutboundExecutionRecordV1 = {
      id,
      clueId: opts.clueId,
      sessionKey: opts.sessionKey,
      replyToMsgId: opts.replyToMsgId,
      text: cleanText,
      status: delaySeconds > 0 ? 'countdown' : 'pending_ack',
      idempotencyKey: randomUUID(),
      attemptCount: 0,
      delaySeconds,
      countdownEndsAt,
      createdAt: now,
    };

    this.db
      .prepare(
        `INSERT INTO v1_outbound_queue (
          id, clue_id, session_key, reply_to_msg_id, text, status, delay_seconds, countdown_ends_at, created_at, idempotency_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.clueId ?? null,
        record.sessionKey,
        record.replyToMsgId ?? null,
        record.text,
        record.status,
        record.delaySeconds,
        record.countdownEndsAt,
        record.createdAt,
        record.idempotencyKey!,
      );

    if (delaySeconds <= 0) {
      void this.dispatchNow(record.id);
    } else {
      const timer = setTimeout(() => {
        this.timers.delete(record.id);
        void this.dispatchNow(record.id);
      }, delaySeconds * 1000);
      timer.unref?.();
      this.timers.set(record.id, timer);
    }

    this.onStateChange?.();
    return record;
  }

  setSendCallback(callback: OutboundSender): void {
    this.sendCallback = callback;
  }

  async retryOutbound(outboundId: string): Promise<OutboundExecutionRecordV1 | null> {
    const cur = this.getOutbound(outboundId);
    if (cur?.status !== 'send_failed') return cur;
    // A personal-channel submission has no server deduplication key. Reconcile its history first.
    if (!cur.idempotencyKey || cur.errorReason?.startsWith('indeterminate_')) return cur;
    return this.dispatchNow(outboundId, true);
  }

  async dispatchNow(outboundId: string, retryFailed = false): Promise<OutboundExecutionRecordV1 | null> {
    const timer = this.timers.get(outboundId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(outboundId);
    }
    const cur = this.getOutbound(outboundId);
    if (!cur || cur.status === 'sent' || cur.status === 'recalled' || this.inFlightOutbounds.has(outboundId)) return cur;
    const claimed = this.db.prepare(`UPDATE v1_outbound_queue
      SET status = 'pending_ack', attempt_count = attempt_count + 1, error_reason = NULL,
          idempotency_key = COALESCE(idempotency_key, ?)
      WHERE id = ? AND attempt_count = ? AND (status = 'countdown' OR
        (status = 'pending_ack' AND attempt_count = 0) OR
        (status = 'send_failed' AND ? = 1 AND idempotency_key IS NOT NULL AND
          COALESCE(error_reason, '') NOT GLOB 'indeterminate_*'))`)
      .run(cur.idempotencyKey ?? randomUUID(), outboundId, cur.attemptCount ?? 0, Number(retryFailed));
    if (!claimed.changes) return this.getOutbound(outboundId);

    this.inFlightOutbounds.add(outboundId);
    try {
      this.onStateChange?.();
      const pending = this.getOutbound(outboundId)!;
      let receipt: string;
      try {
        if (!this.sendCallback) throw new Error('未配置飞书发送通道');
        const sent = await this.sendCallback(pending, cur.errorReason);
        if (typeof sent?.feishuMsgId !== 'string' || !sent.feishuMsgId.trim()) {
          throw new Error('飞书未返回有效 message_id 回执');
        }
        receipt = sent.feishuMsgId.trim();
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        this.db.prepare(`UPDATE v1_outbound_queue SET status = 'send_failed', error_reason = ?, sent_at = NULL
          WHERE id = ? AND status = 'pending_ack'`).run(reason, outboundId);
        return this.getOutbound(outboundId);
      }
      this.db.prepare(`UPDATE v1_outbound_queue SET status = 'sent', sent_at = ?, feishu_msg_id = ?
        WHERE id = ? AND status = 'pending_ack'`).run(Date.now(), receipt, outboundId);
      return this.getOutbound(outboundId);
    } finally {
      this.inFlightOutbounds.delete(outboundId);
      this.onStateChange?.();
    }
  }

  /**
   * Cancels an in-flight 60s countdown OR recalls an already-sent Feishu message!
   */
  async recallOutbound(outboundId: string, nowMs = Date.now()): Promise<{ ok: boolean; reason: string }> {
    const timer = this.timers.get(outboundId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(outboundId);
    }
    const cur = this.getOutbound(outboundId);
    if (!cur) return { ok: false, reason: 'Outbound record not found' };
    if (cur.status === 'recalled') return { ok: true, reason: 'Already recalled' };

    if (cur.status === 'pending_ack' || cur.status === 'send_failed') {
      return { ok: false, reason: '缺少飞书发送回执，无法确认撤回' };
    }
    if (cur.status === 'sent' && this.recallCallback) {
      await this.recallCallback(cur);
    }

    const recalled = this.db.prepare(`UPDATE v1_outbound_queue SET status = 'recalled', recalled_at = ?
      WHERE id = ? AND status = ?`).run(nowMs, outboundId, cur.status);
    if (!recalled.changes) return { ok: false, reason: '代发状态已变更，请刷新后重试' };
    this.onStateChange?.();
    return {
      ok: true,
      reason: cur.status === 'countdown' ? '已在倒计时缓冲期内拦下，未对外发出' : '已调用飞书撤回代发消息',
    };
  }

  getOutbound(id: string): OutboundExecutionRecordV1 | null {
    const r = this.db.prepare(`SELECT * FROM v1_outbound_queue WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    if (!r) return null;
    return this.mapOutboundRow(r);
  }

  listOutboundForSession(sessionKey: string): OutboundExecutionRecordV1[] {
    const rows = this.db
      .prepare(`SELECT * FROM v1_outbound_queue WHERE session_key = ? ORDER BY created_at DESC LIMIT 30`)
      .all(sessionKey) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapOutboundRow(r));
  }

  private mapOutboundRow(r: Record<string, unknown>): OutboundExecutionRecordV1 {
    return {
      id: String(r.id),
      clueId: r.clue_id ? String(r.clue_id) : undefined,
      sessionKey: String(r.session_key),
      replyToMsgId: r.reply_to_msg_id ? String(r.reply_to_msg_id) : undefined,
      text: String(r.text),
      status: r.status as OutboundExecutionRecordV1['status'],
      idempotencyKey: r.idempotency_key ? String(r.idempotency_key) : undefined,
      errorReason: r.error_reason ? String(r.error_reason) : undefined,
      attemptCount: Number(r.attempt_count ?? 0),
      delaySeconds: Number(r.delay_seconds),
      countdownEndsAt: Number(r.countdown_ends_at),
      feishuMsgId: r.feishu_msg_id ? String(r.feishu_msg_id) : undefined,
      createdAt: Number(r.created_at),
      sentAt: r.sent_at !== null && r.sent_at !== undefined ? Number(r.sent_at) : undefined,
      recalledAt: r.recalled_at !== null && r.recalled_at !== undefined ? Number(r.recalled_at) : undefined,
    };
  }
}
