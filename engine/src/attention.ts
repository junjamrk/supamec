import { formatDay, type SpyDb } from './db.js';
import type { CardChannel, TriggersConfig, UserStateSnapshot } from './types.js';

export type IntentKind = 'chatter' | 'inform' | 'question' | 'decision';

export interface AttentionInput {
  senderId?: string;
  isBoss?: boolean;
  isVip?: boolean;
  isBot?: boolean;
  intent: IntentKind;
  isP0?: boolean;
  ddlHours?: number;
  policyKey?: string;
  userState?: UserStateSnapshot;
  now?: number;
}

export interface AttentionDecision {
  senderWeight: 0 | 1 | 2 | 3;
  intentWeight: 0 | 1 | 2 | 3;
  urgency: 1 | 2;
  score: number;
  rawChannel: CardChannel;
  channel: CardChannel;
  wouldInterrupt: boolean;
  calibrationPending: boolean;
  delivery: 'mac' | 'remote';
  reasons: string[];
}

export interface CalibrationStatus {
  unlocked: boolean;
  elapsed_days: number;
  calibrate_days: number;
  total_samples: number;
  min_samples: number;
  positive_samples: number;
  positive_rate: number;
}

export interface EveningLedgerStats {
  day: string;
  interrupts: number;
  decide_total: number;
  decide_handled: number;
  silent_done: number;
  auto_collapsed: number;
  grant_auto: number;
  adopt_rate: number;
}

const CHANNEL_ORDER: readonly CardChannel[] = ['silent', 'digest', 'decide', 'interrupt'];

const DEEP_CODING_APP_PATTERNS = [
  /visual studio code/i,
  /^code$/i,
  /cursor/i,
  /xcode/i,
  /intellij/i,
  /goland/i,
  /webstorm/i,
  /pycharm/i,
  /clion/i,
  /rustrover/i,
  /android studio/i,
  /zed/i,
  /antigravity/i,
  /neovim/i,
  /\bvim\b/i,
];

function demoteChannel(channel: CardChannel, steps: number): CardChannel {
  if (steps <= 0) return channel;
  const idx = CHANNEL_ORDER.indexOf(channel);
  const nextIdx = Math.max(0, idx - steps);
  return CHANNEL_ORDER[nextIdx] ?? 'silent';
}

function parseWorkdayWindow(spec: string): { startMin: number; endMin: number } {
  const m = spec.trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!m || !m[1] || !m[2] || !m[3] || !m[4]) {
    return { startMin: 9 * 60, endMin: 21 * 60 };
  }
  const startMin = Number(m[1]) * 60 + Number(m[2]);
  const endMin = Number(m[3]) * 60 + Number(m[4]);
  return { startMin, endMin };
}

export function isDeepCodingApp(frontApp: string): boolean {
  const trimmed = frontApp.trim();
  if (!trimmed) return false;
  return DEEP_CODING_APP_PATTERNS.some((re) => re.test(trimmed));
}

export class AttentionEngine {
  constructor(
    private readonly db: SpyDb,
    private readonly triggers: TriggersConfig,
    private readonly now: () => number = () => Date.now(),
  ) {}

  getDeliveryConfig(): { mac_idle_s: number; mac_heartbeat_stale_s: number } {
    return {
      mac_idle_s: this.triggers.delivery.mac_idle_s,
      mac_heartbeat_stale_s: this.triggers.delivery.mac_heartbeat_stale_s ?? 20,
    };
  }

  computeSenderWeight(
    input: Pick<AttentionInput, 'senderId' | 'isBoss' | 'isVip' | 'isBot'>,
  ): 0 | 1 | 2 | 3 {
    if (input.isBot) return 0;
    if (
      input.isBoss ||
      (input.senderId !== undefined && this.triggers.feishu.boss.includes(input.senderId))
    ) {
      return 3;
    }
    if (input.isVip) return 2;
    return 1;
  }

  computeIntentWeight(intent: IntentKind): 0 | 1 | 2 | 3 {
    switch (intent) {
      case 'chatter':
        return 0;
      case 'inform':
        return 1;
      case 'question':
        return 2;
      case 'decision':
        return 3;
    }
  }

  computeUrgency(input: Pick<AttentionInput, 'isP0' | 'ddlHours'>): 1 | 2 {
    if (input.isP0) return 2;
    if (input.ddlHours !== undefined && input.ddlHours < 4) return 2;
    return 1;
  }

  scoreToChannel(score: number): CardChannel {
    if (score >= 9) return 'interrupt';
    if (score >= 4) return 'decide';
    if (score >= 1) return 'digest';
    return 'silent';
  }

  isWithinActiveHours(ts: number = this.now()): boolean {
    const d = new Date(ts);
    const dayOfWeek = d.getDay();
    if (dayOfWeek === 0 || dayOfWeek === 6) return false;
    const { startMin, endMin } = parseWorkdayWindow(this.triggers.active_hours.workday);
    const curMin = d.getHours() * 60 + d.getMinutes();
    return curMin >= startMin && curMin < endMin;
  }

  getCalibrationStatus(now: number = this.now()): CalibrationStatus {
    const stats = this.db.getCalibrationStats(now);
    const calibrateDays = this.triggers.delivery.calibrate_days;
    const minSamples = this.triggers.delivery.calibrate_min_samples;
    const unlocked =
      calibrateDays <= 0 || (stats.totalSamples >= minSamples && stats.positiveRate >= 0.8);
    return {
      unlocked,
      elapsed_days: Number(stats.elapsedDays.toFixed(2)),
      calibrate_days: calibrateDays,
      total_samples: stats.totalSamples,
      min_samples: minSamples,
      positive_samples: stats.positiveSamples,
      positive_rate: stats.positiveRate,
    };
  }

  isCalibrationUnlocked(now: number = this.now()): boolean {
    return this.getCalibrationStatus(now).unlocked;
  }

  /**
   * Single-device Interrupt delivery selector (P1-19):
   * Routes to `'mac'` ONLY IF:
   * - `updated_at > 0`
   * - heartbeat is fresh: `(nowMs - updated_at) <= (mac_heartbeat_stale_s ?? 20) * 1000`
   * - AFFIRMATIVE `can_notify === true` (missing or false routes to `'remote'`)
   * - `!locked && !in_meeting && idle < mac_idle_s`
   * Otherwise routes to `'remote'`.
   */
  selectDeliveryTarget(
    explicitUserState?: UserStateSnapshot,
    nowMs: number = this.now(),
  ): 'mac' | 'remote' {
    const state = explicitUserState ?? this.db.getUserState();
    if (!state || state.updated_at <= 0) {
      return 'remote';
    }
    const staleThresholdMs = (this.triggers.delivery.mac_heartbeat_stale_s ?? 20) * 1000;
    const ageMs = nowMs - state.updated_at;
    // R4-27: Reject both stale (> threshold) AND future/clock-rollback (< 0) heartbeat timestamps!
    if (ageMs < 0 || ageMs > staleThresholdMs) {
      return 'remote';
    }
    if (state.can_notify !== true) {
      return 'remote';
    }
    // R4-27: Require a finite, positive, FRESH `can_notify_at` capability timestamp in `[0, staleThresholdMs]`!
    // Missing, stale, or future/clock-rollback `can_notify_at` MUST route remote!
    const canNotifyAt = (state as UserStateSnapshot & { can_notify_at?: number }).can_notify_at;
    if (
      typeof canNotifyAt !== 'number' ||
      !Number.isFinite(canNotifyAt) ||
      canNotifyAt <= 0
    ) {
      return 'remote';
    }
    const capAgeMs = nowMs - canNotifyAt;
    if (capAgeMs < 0 || capAgeMs > staleThresholdMs) {
      return 'remote';
    }
    const macActive =
      !state.locked &&
      state.idle < this.triggers.delivery.mac_idle_s &&
      !state.in_meeting;
    return macActive ? 'mac' : 'remote';
  }

  evaluate(input: AttentionInput): AttentionDecision {
    const now = input.now ?? this.now();
    const isP0 = Boolean(input.isP0);
    const senderWeight = this.computeSenderWeight(input);
    const intentWeight = this.computeIntentWeight(input.intent);
    const urgency = this.computeUrgency(input);
    const score = senderWeight * intentWeight * urgency;
    const rawChannel: CardChannel = isP0 ? 'interrupt' : this.scoreToChannel(score);
    let channel: CardChannel = rawChannel;
    let wouldInterrupt = false;
    let calibrationPending = false;
    const reasons: string[] = [];

    if (isP0) {
      reasons.push('P0 告警');
    } else {
      reasons.push(`确定性打分 ${score}（发送者 ${senderWeight} × 意图 ${intentWeight} × 紧迫 ${urgency}）`);
    }

    if (input.policyKey) {
      const policy = this.db.getPolicy(input.policyKey);
      if (policy && policy.demote > 0) {
        const prev = channel;
        channel = demoteChannel(channel, policy.demote);
        if (prev !== channel) {
          reasons.push(`已降权策略（-${policy.demote} 档）`);
        }
      }
    }

    if (this.triggers.active_hours.p0_only_outside && !this.isWithinActiveHours(now) && !isP0) {
      if (channel === 'interrupt') {
        wouldInterrupt = true;
        channel = 'decide';
        reasons.push('非工作时段（仅放行 P0）');
      } else if (channel === 'decide') {
        channel = 'digest';
        reasons.push('非工作时段归入摘要');
      }
    }

    const state = input.userState ?? this.db.getUserState();
    const staleThresholdMs = (this.triggers.delivery.mac_heartbeat_stale_s ?? 20) * 1000;
    const hasFreshState =
      Boolean(input.userState) ||
      (state.updated_at > 0 && now - state.updated_at <= staleThresholdMs);
    if (hasFreshState && !isP0) {
      if (state.in_meeting) {
        if (channel === 'interrupt') {
          wouldInterrupt = true;
          channel = 'decide';
          reasons.push('开会中挂起非 P0 打断');
        } else if (channel === 'decide') {
          channel = 'digest';
          reasons.push('开会中暂缓非 P0 决策');
        }
      } else {
        if (isDeepCodingApp(state.front_app)) {
          const prev = channel;
          channel = demoteChannel(channel, 1);
          if (prev === 'interrupt') wouldInterrupt = true;
          if (prev !== channel) {
            reasons.push(`深度编码中（${state.front_app}）上调阈值一档`);
          }
        }
        if (state.focus.trim().length > 0 && channel !== 'silent') {
          const prev = channel;
          channel = demoteChannel(channel, 1);
          if (prev === 'interrupt') wouldInterrupt = true;
          if (prev !== channel) {
            reasons.push(`专注模式（${state.focus.trim()}）上调阈值一档`);
          }
        }
      }
    }

    if (channel === 'interrupt' && !isP0) {
      const cal = this.getCalibrationStatus(now);
      if (!cal.unlocked) {
        channel = 'decide';
        wouldInterrupt = true;
        calibrationPending = true;
        const pct = Math.round(cal.positive_rate * 100);
        reasons.push(
          `打断校准中（${cal.total_samples}/${cal.min_samples} 样本，👍 ${pct}%）`,
        );
      }
    }

    if (channel === 'interrupt' && !isP0) {
      const day = formatDay(now);
      const used = this.db.getAttentionCount('interrupt', day);
      const cap = this.triggers.delivery.interrupt_per_workday;
      if (used >= cap) {
        channel = 'decide';
        wouldInterrupt = true;
        reasons.push(`本应打断（今日配额已满 ${used}/${cap}）`);
      }
    }

    const delivery = this.selectDeliveryTarget(input.userState, now);

    return {
      senderWeight,
      intentWeight,
      urgency,
      score,
      rawChannel,
      channel,
      wouldInterrupt,
      calibrationPending,
      delivery,
      reasons,
    };
  }

  recordChannelEvent(channel: CardChannel, opts?: { isP0?: boolean; now?: number }): void {
    const day = formatDay(opts?.now ?? this.now());
    if (channel === 'interrupt') {
      this.db.incrementAttention(opts?.isP0 ? 'interrupt_p0' : 'interrupt', 1, day);
    } else if (channel === 'decide') {
      this.db.incrementAttention('decide', 1, day);
    } else if (channel === 'silent') {
      this.db.incrementAttention('silent', 1, day);
    } else if (channel === 'digest') {
      this.db.incrementAttention('digest', 1, day);
    }
  }

  formatEveningLedger(day: string = formatDay(this.now())): {
    text: string;
    stats: EveningLedgerStats;
  } {
    const summary = this.db.getAttentionDaySummary(day);
    const interrupts = (summary.interrupt ?? 0) + (summary.interrupt_p0 ?? 0);
    const decideHandled = summary.decide_handled ?? 0;
    const decideTotal = Math.max(summary.decide ?? 0, decideHandled);
    const silentDone = summary.silent ?? 0;
    const autoCollapsed = summary.auto_collapsed ?? 0;
    const grantAuto = summary.grant_auto ?? 0;
    const accepted = summary.accepted ?? 0;
    const dismissed = summary.dismissed ?? 0;
    const decidedPool = accepted + dismissed;
    const adoptRate = decidedPool > 0 ? Math.round((accepted / decidedPool) * 100) : 0;

    const stats: EveningLedgerStats = {
      day,
      interrupts,
      decide_total: decideTotal,
      decide_handled: decideHandled,
      silent_done: silentDone,
      auto_collapsed: autoCollapsed,
      grant_auto: grantAuto,
      adopt_rate: adoptRate,
    };

    const text = `打断 ${interrupts}｜待决 ${decideTotal}（已处理 ${decideHandled}）｜静默搞定 ${silentDone}｜自动撤销 ${autoCollapsed}｜自动执行 ${grantAuto}｜采纳率 ${adoptRate}%`;
    return { text, stats };
  }

  formatDigest(
    slot: '09:30' | '13:30' | '18:00',
    opts?: {
      day?: string;
      meetings?: Array<{ title: string; preloaded: boolean }>;
      extraLines?: string[];
    },
  ): string[] {
    const day = opts?.day ?? formatDay(this.now());
    const openDecide = this.db.listCards({ channel: ['interrupt', 'decide'], state: 'open' });
    const openDigest = this.db.listCards({ channel: 'digest', state: 'open' });
    const summary = this.db.getAttentionDaySummary(day);
    const lines: string[] = [];

    if (slot === '09:30') {
      lines.push(`【晨报 09:30】待决定 ${openDecide.length} 项 · 昨夜静默搞定 ${summary.silent ?? 0} 项`);
      const meetings = opts?.meetings ?? [];
      if (meetings.length > 0) {
        const mSummary = meetings
          .slice(0, 3)
          .map((m) => `${m.title}(${m.preloaded ? '已预载' : '待预载'})`)
          .join('、');
        lines.push(`今日会议：${mSummary}`);
      } else {
        lines.push('今日会议：暂无需要预载的会议');
      }
    } else if (slot === '13:30') {
      lines.push(`【午间摘要 13:30】待决定 ${openDecide.length} 项 · FYI ${openDigest.length} 项`);
    } else {
      const ledger = this.formatEveningLedger(day);
      lines.push(`【晚间账本 18:00】${ledger.text}`);
    }

    for (const extra of opts?.extraLines ?? []) {
      if (lines.length >= 7) break;
      const trimmed = extra.trim();
      if (trimmed) lines.push(trimmed);
    }

    for (const card of openDigest) {
      if (lines.length >= 7) break;
      const headline = card.lines[0];
      if (headline) lines.push(`· ${headline}`);
    }

    return lines.slice(0, 7);
  }
}
