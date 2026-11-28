import { createHash } from 'node:crypto';
import type { ExtendedFingerprintRecord, SpyDb } from './db.js';
import type { JobScenario, TriggersConfig } from './types.js';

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
  | { action: 'wait'; fp: string; groupUntil: number; hits: number; episodeGen: number }
  | { action: 'claim'; fp: string; jobId: string; hits: number; episodeGen: number }
  | {
      action: 'merge';
      fp: string;
      reason: 'inflight' | 'cooldown';
      hits: number;
      inflightJob: string | null;
      cooldownUntil: number | null;
      episodeGen: number;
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
    const escapeKey = (s: string): string =>
      s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/=/g, '\\=');
    const escapeVal = (s: string): string =>
      s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
    const canonical = keys
      .map((k) => `${escapeKey(k)}=${escapeVal((fields[k] ?? '').trim().toLowerCase())}`)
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
   * Handles alert ingestion with persisted episode payload, durable `episode_gen`,
   * fresh group_wait per episode, atomic Single-Flight locking, recovery suppression, and cooldown (P0-06).
   */
  ingestAlert(opts: {
    fp: string;
    jobId: string;
    scenario?: string;
    immediate?: boolean;
    payload?: Record<string, unknown> | null;
    now?: number;
  }): GateAlertDecision {
    const now = opts.now ?? this.now();
    const scenario = opts.scenario ?? 's2_soc';
    const groupWaitMs = this.triggers.soc.group_wait_s * 1000;

    return this.db.transaction(() => {
      const existing = this.db.getFingerprint(opts.fp);
      const isPayloadP0 = (p: Record<string, unknown> | null | undefined): boolean => {
        if (!p) return false;
        if (p.is_p0 === true) return true;
        return this.isP0Alert({
          rule_id: typeof p.rule_id === 'string' ? p.rule_id : undefined,
          rate_per_min: typeof p.rate_per_min === 'number' ? p.rate_per_min : undefined,
        });
      };
      const existingWasP0 = isPayloadP0(existing?.payload);
      const incomingIsP0 = isPayloadP0(opts.payload);
      const isLiveP0Escalation =
        Boolean(existing) &&
        existing!.inflight_job === null &&
        existing!.recovered_at === null &&
        existing!.cooldown_until !== null &&
        existing!.cooldown_until >= now &&
        incomingIsP0 &&
        !existingWasP0;

      // R32 P0-5 & R34 P0-4:
      // - Once an incident has recovered (`existing.recovered_at !== null`), cooldown MUST NOT suppress a new outage!
      // - When a live non-P0 incident escalates to P0 during cooldown (`isLiveP0Escalation`), bypass cooldown and
      //   claim immediately so the worker runs on `interrupt` and surfaces P0 RCA/mitigations!
      if (
        existing &&
        (existing.inflight_job !== null ||
          (!isLiveP0Escalation &&
            existing.recovered_at === null &&
            existing.cooldown_until !== null &&
            existing.cooldown_until >= now))
      ) {
        const claim = this.db.claimFingerprint(opts.fp, opts.jobId, now, scenario, opts.payload);
        return {
          action: 'merge',
          fp: opts.fp,
          reason: claim.record.inflight_job ? 'inflight' : 'cooldown',
          hits: claim.record.hits,
          inflightJob: claim.record.inflight_job,
          cooldownUntil: claim.record.cooldown_until,
          episodeGen: claim.record.episode_gen,
        };
      }

      if (
        existing &&
        existing.recovered_at === null &&
        existing.group_until !== null &&
        !opts.immediate &&
        now < existing.group_until
      ) {
        const updated = this.db.incrementFingerprintHits(opts.fp, now, opts.payload)!;
        return {
          action: 'wait',
          fp: opts.fp,
          groupUntil: existing.group_until,
          hits: updated.hits,
          episodeGen: updated.episode_gen,
        };
      }

      const isNewEpisode =
        !existing ||
        existing.recovered_at !== null ||
        existing.group_until === null ||
        isLiveP0Escalation ||
        (existing.cooldown_until !== null && existing.cooldown_until < now);

      if (isNewEpisode) {
        if (groupWaitMs > 0 && !opts.immediate && !isLiveP0Escalation) {
          const groupUntil = now + groupWaitMs;
          const started = this.db.startFingerprintEpisode(
            opts.fp,
            scenario,
            groupUntil,
            now,
            opts.payload,
          );
          return {
            action: 'wait',
            fp: opts.fp,
            groupUntil,
            hits: started.hits,
            episodeGen: started.episode_gen,
          };
        }
        this.db.startFingerprintEpisode(opts.fp, scenario, null, now, opts.payload);
      } else {
        // R42 P0-07: An incoming firing that directly claims an expired `group_wait` episode IS an additional
        // hit on that episode (`hits` >= 1 for a 2-firing episode) so restart floor inference never loses its peak!
        this.db.incrementFingerprintHits(opts.fp, now, opts.payload);
      }

      const claim = this.db.claimFingerprint(opts.fp, opts.jobId, now, scenario, opts.payload);
      if (claim.claimed) {
        return {
          action: 'claim',
          fp: opts.fp,
          jobId: opts.jobId,
          hits: claim.record.hits,
          episodeGen: claim.record.episode_gen,
        };
      }
      return {
        action: 'merge',
        fp: opts.fp,
        reason: claim.record.inflight_job ? 'inflight' : 'cooldown',
        hits: claim.record.hits,
        inflightJob: claim.record.inflight_job,
        cooldownUntil: claim.record.cooldown_until,
        episodeGen: claim.record.episode_gen,
      };
    });
  }

  claimSingleFlight(
    fp: string,
    jobId: string,
    scenario: string = 's2_soc',
    now: number = this.now(),
    payload?: Record<string, unknown> | null,
    expectedGen?: number,
  ): { claimed: boolean; record: ExtendedFingerprintRecord } {
    return this.db.claimFingerprint(fp, jobId, now, scenario, payload, expectedGen);
  }

  flushDueGroupWaits(
    makeJobId: (fp: ExtendedFingerprintRecord) => string,
    now: number = this.now(),
  ): Array<{
    fp: string;
    jobId: string;
    hits: number;
    scenario: string;
    episodeGen: number;
    fixAttempts: number;
    payload: Record<string, unknown> | null;
  }> {
    const due = this.db.listDueFingerprints(now);
    const claimed: Array<{
      fp: string;
      jobId: string;
      hits: number;
      scenario: string;
      episodeGen: number;
      fixAttempts: number;
      payload: Record<string, unknown> | null;
    }> = [];
    for (const item of due) {
      const jobId = makeJobId(item);
      const res = this.db.claimFingerprint(item.fp, jobId, now, item.scenario, undefined, item.episode_gen);
      if (res.claimed) {
        claimed.push({
          fp: item.fp,
          jobId,
          hits: res.record.hits,
          scenario: item.scenario,
          episodeGen: res.record.episode_gen,
          fixAttempts: res.record.fix_attempts,
          payload: res.record.payload ?? null,
        });
      }
    }
    return claimed;
  }

  /**
   * P0-06: Verifies BOTH `inflight_job === jobId` AND `episode_gen === expectedGen`.
   */
  verifyOwner(fp: string, jobId: string, expectedGen?: number): boolean {
    return this.db.verifyFingerprintOwner(fp, jobId, expectedGen);
  }

  completeFingerprint(
    fp: string,
    jobIdOrNow?: string | number,
    nowArg?: number,
    expectedGen?: number,
  ): boolean {
    const cooldownMs = this.triggers.soc.cooldown_min * 60_000;
    if (typeof jobIdOrNow === 'string') {
      return this.db.releaseFingerprint(fp, cooldownMs, nowArg ?? this.now(), jobIdOrNow, expectedGen);
    }
    return this.db.releaseFingerprint(fp, cooldownMs, jobIdOrNow ?? this.now());
  }

  releaseSingleFlight(
    fp: string,
    jobId: string,
    cooldownMs: number = 0,
    now: number = this.now(),
    expectedGen?: number,
  ): boolean {
    return this.db.releaseFingerprint(fp, cooldownMs, now, jobId, expectedGen);
  }

  cancelFingerprint(
    fp: string,
    now: number = this.now(),
    expectedJobId?: string,
    recoveryReceivedAt?: number,
  ): boolean {
    return this.db.markFingerprintRecovered(fp, now, expectedJobId, recoveryReceivedAt);
  }

  /**
   * R30 P1-3: Resolves all target SOC fingerprints for a recovery alert, falling back to active
   * `(rule_id, service)` episodes when the recovery notification omits the original `error` field!
   */
  resolveSocRecoveryFingerprints(alert: {
    rule_id?: string;
    service?: string;
    error?: string;
    error_class?: string;
    top_frame?: string;
  }): string[] {
    // R31 P0-3, R39 P0-07 & R40 P1-10:
    // - When `alert.error` is present, target `exactFp`, AND if `alert.error` has multiline stack frames
    //   while `exactFp` is not active, also check the single-line `firstLineFp` (`top_frame: ''`) so
    //   fingerprints ingested under older single-line error parsing still close cleanly across upgrade!
    // - When `alert.error` is omitted, resolve strictly via `findActiveSocFingerprintsByRuleAndService`.
    if (alert.error && alert.error.trim()) {
      const exactFp = this.computeSocFingerprint(alert);
      const exactRec = this.db.getFingerprint(exactFp);
      // R41 P0-07: If `exactFp` ALREADY exists in `fingerprints` (whether active OR already closed by an earlier
      // stack-specific recovery), NEVER fall through to `legacySingleLineFp` (which could falsely close an
      // independent frameless P0 sharing `(rule_id, service)`!).
      if (exactRec) {
        return [exactFp];
      }
      if (alert.error.includes('\n')) {
        const firstLine = alert.error.split(/\r?\n/)[0]?.trim() ?? '';
        if (firstLine) {
          const legacySingleLineFp = this.computeSocFingerprint({
            rule_id: alert.rule_id,
            service: alert.service,
            error: firstLine,
            top_frame: '',
          });
          if (legacySingleLineFp !== exactFp) {
            const legacyRec = this.db.getFingerprint(legacySingleLineFp);
            const legacyErr =
              typeof legacyRec?.payload?.error === 'string' ? legacyRec.payload.error : '';
            const legacyRawText =
              typeof legacyRec?.payload?.raw_text === 'string'
                ? legacyRec.payload.raw_text
                : undefined;
            const alertTopFrame = extractTopFrame(alert.error).trim().toLowerCase();
            // R42 P0-01: When `legacyRec` has `raw_text`, ONLY fall back if `raw_text` actually came from the
            // same multiline stack frame (parent single-line truncation) — NEVER close a genuinely frameless live P0!
            const rawTextMatchesStack =
              legacyRawText === undefined ||
              extractTopFrame(legacyRawText).trim().toLowerCase() === alertTopFrame;
            if (
              legacyRec &&
              legacyRec.recovered_at === null &&
              !legacyErr.includes('\n') &&
              rawTextMatchesStack
            ) {
              return [legacySingleLineFp];
            }
          }
        }
      }
      return [exactFp];
    }
    return this.db.findActiveSocFingerprintsByRuleAndService(
      alert.rule_id ?? '',
      alert.service,
    );
  }

  recoverOrphanedClaims(
    activeJobIds: ReadonlySet<string> = new Set(),
    now: number = this.now(),
  ): string[] {
    return this.db.recoverOrphanedFingerprints(activeJobIds, now);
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
