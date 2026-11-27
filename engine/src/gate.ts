import { createHash } from 'node:crypto';
import type { SpyDb } from './db.js';
import type { FingerprintRecord, JobScenario, TriggersConfig } from './types.js';

export type BudgetLane = 'reply' | 'fix' | 'grill';

export interface IgnoreCheckInput {
  text?: string;
  isBot?: boolean;
  isMuted?: boolean;
  isSelf?: boolean;
}

export interface IgnoreCheckResult {
  ignore: boolean;
  reason?: string;
}

export type GateAlertDecision =
  | { action: 'wait'; fp: string; groupUntil: number; hits: number }
  | { action: 'claim'; fp: string; jobId: string; hits: number }
  | {
      action: 'merge';
      fp: string;
      reason: 'inflight' | 'cooldown';
      hits: number;
      inflightJob: string | null;
      cooldownUntil: number | null;
    };

export interface BudgetCheckResult {
  allowed: boolean;
  reason?: string;
  dailyUsed: number;
  dailyCap: number;
  laneRunning: number;
  laneCap: number;
}

const LANE_SCENARIOS: Record<BudgetLane, JobScenario[]> = {
  reply: ['s1_reply'],
  fix: ['s2_soc', 's3_meego', 's5_spec'],
  grill: ['s4_meeting'],
};

export function extractErrorClass(errorText?: string): string {
  if (!errorText) return '';
  const firstLine = errorText.split('\n')[0]?.trim() ?? '';
  const colonIdx = firstLine.indexOf(':');
  if (colonIdx > 0 && colonIdx <= 64) {
    return firstLine.slice(0, colonIdx).trim();
  }
  return firstLine.slice(0, 64).trim();
}

export function extractTopFrame(errorText?: string): string {
  if (!errorText) return '';
  const lines = errorText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line && (/^\s*at\s+/.test(line) || /\.go:\d+|\.ts:\d+|\.js:\d+|\.py:\d+/.test(line))) {
      return line;
    }
  }
  return '';
}

export class Gate {
  private readonly ignorePatterns: RegExp[];

  constructor(
    private readonly db: SpyDb,
    private readonly triggers: TriggersConfig,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.ignorePatterns = this.triggers.feishu.ignore.patterns
      .map((pattern) => {
        try {
          return new RegExp(pattern);
        } catch {
          return null;
        }
      })
      .filter((re): re is RegExp => re !== null);
  }

  static computeFingerprint(
    fields: Record<string, string | undefined | null>,
    keys: string[] = ['rule_id', 'service', 'error_class', 'top_frame'],
  ): string {
    const canonical = keys
      .map((k) => `${k}=${(fields[k] ?? '').trim().toLowerCase()}`)
      .join('|');
    return createHash('sha256').update(canonical).digest('hex').slice(0, 24);
  }

  computeSocFingerprint(alert: {
    rule_id?: string;
    service?: string;
    error?: string;
    error_class?: string;
    top_frame?: string;
  }): string {
    const fields: Record<string, string | undefined> = {
      rule_id: alert.rule_id,
      service: alert.service,
      error: alert.error,
      error_class: alert.error_class ?? extractErrorClass(alert.error),
      top_frame: alert.top_frame ?? extractTopFrame(alert.error),
    };
    return Gate.computeFingerprint(fields, this.triggers.soc.fingerprint);
  }

  shouldIgnoreMessage(input: IgnoreCheckInput): IgnoreCheckResult {
    if (input.isSelf) {
      return { ignore: true, reason: 'self_message' };
    }
    if (this.triggers.feishu.ignore.bots && input.isBot) {
      return { ignore: true, reason: 'bot_sender' };
    }
    if (this.triggers.feishu.ignore.muted && input.isMuted) {
      return { ignore: true, reason: 'muted_chat' };
    }
    const text = (input.text ?? '').trim();
    if (text.length === 0) {
      return { ignore: true, reason: 'empty_text' };
    }
    for (const pattern of this.ignorePatterns) {
      if (pattern.test(text)) {
        return { ignore: true, reason: `pattern:${pattern.source}` };
      }
    }
    return { ignore: false };
  }

  isP0Alert(alert: { rule_id?: string; rate_per_min?: number }): boolean {
    const ruleId = alert.rule_id ?? '';
    if (ruleId && this.triggers.soc.p0.rule_prefix.some((prefix) => ruleId.startsWith(prefix))) {
      return true;
    }
    if (
      alert.rate_per_min !== undefined &&
      alert.rate_per_min >= this.triggers.soc.p0.rate_per_min_gte
    ) {
      return true;
    }
    return false;
  }

  /**
   * Handles alert ingestion with group_wait, atomic Single-Flight locking, and cooldown.
   */
  ingestAlert(opts: {
    fp: string;
    jobId: string;
    scenario?: string;
    immediate?: boolean;
    now?: number;
  }): GateAlertDecision {
    const now = opts.now ?? this.now();
    const scenario = opts.scenario ?? 's2_soc';
    const groupWaitMs = this.triggers.soc.group_wait_s * 1000;

    return this.db.transaction(() => {
      const existing = this.db.getFingerprint(opts.fp);

      if (!existing) {
        if (groupWaitMs > 0 && !opts.immediate) {
          const groupUntil = now + groupWaitMs;
          const created = this.db.ensureFingerprint(opts.fp, scenario, groupUntil, now);
          return { action: 'wait', fp: opts.fp, groupUntil, hits: created.hits };
        }
        this.db.ensureFingerprint(opts.fp, scenario, null, now);
        const claim = this.db.claimFingerprint(opts.fp, opts.jobId, now, scenario);
        if (claim.claimed) {
          return { action: 'claim', fp: opts.fp, jobId: opts.jobId, hits: claim.record.hits };
        }
        return {
          action: 'merge',
          fp: opts.fp,
          reason: claim.record.inflight_job ? 'inflight' : 'cooldown',
          hits: claim.record.hits,
          inflightJob: claim.record.inflight_job,
          cooldownUntil: claim.record.cooldown_until,
        };
      }

      // Already inflight or inside cooldown -> run exact Single-Flight SQL which fails & increments hits.
      if (
        existing.inflight_job !== null ||
        (existing.cooldown_until !== null && existing.cooldown_until >= now)
      ) {
        const claim = this.db.claimFingerprint(opts.fp, opts.jobId, now, scenario);
        return {
          action: 'merge',
          fp: opts.fp,
          reason: claim.record.inflight_job ? 'inflight' : 'cooldown',
          hits: claim.record.hits,
          inflightJob: claim.record.inflight_job,
          cooldownUntil: claim.record.cooldown_until,
        };
      }

      // Still inside group_wait window -> accumulate hit and keep waiting.
      if (!opts.immediate && existing.group_until !== null && now < existing.group_until) {
        const updated = this.db.incrementFingerprintHits(opts.fp, now)!;
        return {
          action: 'wait',
          fp: opts.fp,
          groupUntil: existing.group_until,
          hits: updated.hits,
        };
      }

      // Cooldown expired or group_wait elapsed -> attempt Single-Flight lock.
      const claim = this.db.claimFingerprint(opts.fp, opts.jobId, now, scenario);
      if (claim.claimed) {
        return { action: 'claim', fp: opts.fp, jobId: opts.jobId, hits: claim.record.hits };
      }
      return {
        action: 'merge',
        fp: opts.fp,
        reason: claim.record.inflight_job ? 'inflight' : 'cooldown',
        hits: claim.record.hits,
        inflightJob: claim.record.inflight_job,
        cooldownUntil: claim.record.cooldown_until,
      };
    });
  }

  claimSingleFlight(
    fp: string,
    jobId: string,
    scenario: string = 's2_soc',
    now: number = this.now(),
  ): { claimed: boolean; record: FingerprintRecord } {
    return this.db.claimFingerprint(fp, jobId, now, scenario);
  }

  flushDueGroupWaits(
    makeJobId: (fp: FingerprintRecord) => string,
    now: number = this.now(),
  ): Array<{ fp: string; jobId: string; hits: number; scenario: string }> {
    const due = this.db.listDueFingerprints(now);
    const claimed: Array<{ fp: string; jobId: string; hits: number; scenario: string }> = [];
    for (const item of due) {
      const jobId = makeJobId(item);
      const res = this.db.claimFingerprint(item.fp, jobId, now, item.scenario);
      if (res.claimed) {
        claimed.push({
          fp: item.fp,
          jobId,
          hits: res.record.hits,
          scenario: item.scenario,
        });
      }
    }
    return claimed;
  }

  completeFingerprint(fp: string, now: number = this.now()): void {
    const cooldownMs = this.triggers.soc.cooldown_min * 60_000;
    this.db.releaseFingerprint(fp, cooldownMs, now);
  }

  cancelFingerprint(fp: string, now: number = this.now()): void {
    this.db.clearFingerprintInflight(fp, now);
  }

  checkBudget(lane: BudgetLane, now: number = this.now()): BudgetCheckResult {
    const dailyUsed = this.db.countCodexRunsToday(now);
    const dailyCap = this.triggers.budget.codex_runs_per_day;
    const laneCap = this.triggers.budget.lanes[lane];
    const laneRunning = this.db.countRunningJobsByScenario(LANE_SCENARIOS[lane]);

    if (dailyUsed >= dailyCap) {
      return {
        allowed: false,
        reason: `daily_codex_cap_reached:${dailyUsed}/${dailyCap}`,
        dailyUsed,
        dailyCap,
        laneRunning,
        laneCap,
      };
    }
    if (laneRunning >= laneCap) {
      return {
        allowed: false,
        reason: `lane_concurrency_reached:${lane}:${laneRunning}/${laneCap}`,
        dailyUsed,
        dailyCap,
        laneRunning,
        laneCap,
      };
    }
    return {
      allowed: true,
      dailyUsed,
      dailyCap,
      laneRunning,
      laneCap,
    };
  }

  consumeCodexRun(threadKey?: string, now: number = this.now()): number {
    return this.db.recordCodexRun(threadKey, now);
  }
}
