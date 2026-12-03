import { randomUUID } from 'node:crypto';
import type { PersonalEvalHarness } from '../brain/eval-harness.js';
import type { OpenLoopEngine } from '../brain/loops.js';
import type { MemoryMarkdownProjector } from '../brain/projector.js';
import type { BrainReader, UsedMemoryItem } from '../brain/reader.js';
import type { ClaimReconciler } from '../brain/reconciler.js';
import type { BrainStore } from '../brain/store.js';
import type { AutonomyEngineV1 } from './autonomy-v1.js';
import type { CluesEngineV1 } from './clues-engine.js';
import type { MeetingRecordV1 } from './meeting-advisor.js';
import type {
  ChiefStreamMessageV1,
  ClueRecordV1,
  InterruptionChannelV1,
} from './types.js';

export type ProactiveBriefingTriggerV1 =
  | 'morning_first_open'
  | 'return_after_30m'
  | 'post_meeting';

export interface DailyProactiveInitiationProposalV1 {
  id: string;
  title: string;
  rationale: string;
  suggestedAction: string;
  status: 'queued_for_morning' | 'surfaced_in_morning' | 'approved' | 'dismissed';
  surfacedDayKey?: string;
  createdAt: number;
}

export interface ProactiveBriefingRecordV1 {
  id: string;
  trigger: ProactiveBriefingTriggerV1;
  dayKey: string;
  content: string;
  needsYouCount: number;
  autoHandledCount: number;
  surfacedProposalIds: string[];
  undoableClaims: Array<{ claimId: string; subjectName: string; summary: string; undone?: boolean }>;
  coverageWarning?: string;
  chiefMessageId: string;
  createdAt: number;
}

function getUtc8DayKey(ms: number): string {
  const d = new Date(ms + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

/**
 * M3 Proactive Briefings & Strict Interruption Rhythm Engine (Blueprint §4.2 & §6.3):
 *
 * Enforces EVERY row of the Interruption Rhythm Table:
 * 1. Proactive briefings fire ONLY on 3 occasions:
 *    - `morning_first_open` (once per UTC+8 calendar day)
 *    - `return_after_30m` (when returning after > 30 minutes away AND new events occurred)
 *    - `post_meeting` (immediately when a live meeting ends, flushing suppressed alerts)
 * 2. Twin-initiated new work / rule proposals are batched ONCE per day exclusively into the Morning Briefing!
 * 3. Auto-handled clues produce ZERO push alerts and are rolled up into the next briefing.
 * 4. During a live meeting, all non-HUD notifications are suppressed (`suppress_until_after_meeting`).
 * 5. Each clue can trigger AT MOST ONE push alert (`notifiedAt` single-shot cap — zero nagging!).
 * 6. Morning Briefing Undo (`undoBriefingClaim`): tombstones wrong Dream/extracted claim AND automatically
 *    writes a permanent regression question to `evals/questions.yaml`!
 */
export class ProactiveBriefingEngineV1 {
  private readonly store: BrainStore;
  private readonly reconciler: ClaimReconciler;
  private readonly projector: MemoryMarkdownProjector;
  private readonly reader: BrainReader;
  private readonly loops: OpenLoopEngine;
  private readonly harness: PersonalEvalHarness;
  private readonly evalYamlPath: string;
  private readonly autonomy: AutonomyEngineV1;
  private readonly clues: CluesEngineV1;
  private readonly appendChiefMessage: (
    msg: Omit<ChiefStreamMessageV1, 'id' | 'createdAt'> & { id?: string; createdAt?: number },
  ) => ChiefStreamMessageV1;
  private readonly onMacNotification?: (clue: ClueRecordV1) => void;
  private readonly onFeishuMobileCard?: (clue: ClueRecordV1) => Promise<string | undefined>;

  private lastUserActiveAt: number;
  private lastBriefingAt = 0;

  constructor(opts: {
    store: BrainStore;
    reconciler: ClaimReconciler;
    projector: MemoryMarkdownProjector;
    reader: BrainReader;
    loops: OpenLoopEngine;
    harness: PersonalEvalHarness;
    evalYamlPath: string;
    autonomy: AutonomyEngineV1;
    clues: CluesEngineV1;
    appendChiefMessage: (
      msg: Omit<ChiefStreamMessageV1, 'id' | 'createdAt'> & { id?: string; createdAt?: number },
    ) => ChiefStreamMessageV1;
    onMacNotification?: (clue: ClueRecordV1) => void;
    onFeishuMobileCard?: (clue: ClueRecordV1) => Promise<string | undefined>;
    initialNowMs?: number;
  }) {
    this.store = opts.store;
    this.reconciler = opts.reconciler;
    this.projector = opts.projector;
    this.reader = opts.reader;
    this.loops = opts.loops;
    this.harness = opts.harness;
    this.evalYamlPath = opts.evalYamlPath;
    this.autonomy = opts.autonomy;
    this.clues = opts.clues;
    this.appendChiefMessage = opts.appendChiefMessage;
    this.onMacNotification = opts.onMacNotification;
    this.onFeishuMobileCard = opts.onFeishuMobileCard;
    this.lastUserActiveAt = opts.initialNowMs ?? Date.now();

    this.initSchema();
  }

  private initSchema(): void {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS v1_proactive_briefings (
        id TEXT PRIMARY KEY,
        trigger_kind TEXT NOT NULL,
        day_key TEXT NOT NULL,
        content TEXT NOT NULL,
        needs_you_count INTEGER NOT NULL DEFAULT 0,
        auto_handled_count INTEGER NOT NULL DEFAULT 0,
        surfaced_proposals_json TEXT NOT NULL DEFAULT '[]',
        undoable_claims_json TEXT NOT NULL DEFAULT '[]',
        coverage_warning TEXT,
        chief_message_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_v1_briefings_day ON v1_proactive_briefings(day_key, trigger_kind);

      CREATE TABLE IF NOT EXISTS v1_daily_initiations (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        rationale TEXT NOT NULL,
        suggested_action TEXT NOT NULL,
        status TEXT NOT NULL,
        surfaced_day_key TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS v1_suppressed_meeting_alerts (
        clue_id TEXT PRIMARY KEY,
        queued_at INTEGER NOT NULL
      );
    `);
  }

  /**
   * Queues a proactive initiation proposal; NEVER pushes immediately — strictly waits for Morning Briefing!
   */
  queueDailyInitiationProposal(opts: {
    title: string;
    rationale: string;
    suggestedAction: string;
    nowMs?: number;
  }): DailyProactiveInitiationProposalV1 {
    const now = opts.nowMs ?? Date.now();
    const rec: DailyProactiveInitiationProposalV1 = {
      id: `init_${randomUUID().slice(0, 8)}`,
      title: opts.title,
      rationale: opts.rationale,
      suggestedAction: opts.suggestedAction,
      status: 'queued_for_morning',
      createdAt: now,
    };
    this.store.db
      .prepare(
        `INSERT INTO v1_daily_initiations (
          id, title, rationale, suggested_action, status, surfaced_day_key, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.id,
        rec.title,
        rec.rationale,
        rec.suggestedAction,
        rec.status,
        null,
        rec.createdAt,
      );
    return rec;
  }

  decideInitiationProposal(
    proposalId: string,
    approve: boolean,
  ): { ok: boolean; proposal?: DailyProactiveInitiationProposalV1 } {
    const row = this.store.db
      .prepare(`SELECT * FROM v1_daily_initiations WHERE id = ?`)
      .get(proposalId) as Record<string, unknown> | undefined;
    if (!row) return { ok: false };
    const status = approve ? 'approved' : 'dismissed';
    this.store.db
      .prepare(`UPDATE v1_daily_initiations SET status = ? WHERE id = ?`)
      .run(status, proposalId);
    return {
      ok: true,
      proposal: {
        id: String(row.id),
        title: String(row.title),
        rationale: String(row.rationale),
        suggestedAction: String(row.suggested_action),
        status,
        surfacedDayKey: row.surfaced_day_key ? String(row.surfaced_day_key) : undefined,
        createdAt: Number(row.created_at),
      },
    };
  }

  recordSuppressedMeetingAlert(clueId: string, nowMs = Date.now()): void {
    this.store.db
      .prepare(
        `INSERT OR REPLACE INTO v1_suppressed_meeting_alerts (clue_id, queued_at) VALUES (?, ?)`,
      )
      .run(clueId, nowMs);
  }

  /**
   * Enforces the Interruption Rhythm Table for any Clue!
   * Guarantees:
   * - Live meeting -> `suppress_until_after_meeting` (0 immediate notifications)
   * - Single-reminder cap (`clue.notifiedAt`) -> NEVER nags twice for the same clue!
   * - Auto-handled clues -> `briefing_batch` (0 notifications)
   * - Ordinary clues -> `silent_tray` (0 notifications)
   * - Urgent / `strict` / `<2h` / hard-redline `needs_you` clues -> `macos_notification` (at desk)
   *   or `feishu_mobile_card` (away + `workWhileAway = true`)
   */
  async dispatchClueAlertIfEligible(opts: {
    clue: ClueRecordV1;
    isUrgentOrStrictOrRedline: boolean;
    isUserAtDesk: boolean;
    inLiveMeeting: boolean;
    nowMs?: number;
  }): Promise<InterruptionChannelV1> {
    const now = opts.nowMs ?? Date.now();
    const { clue } = opts;

    // Auto-handled / delayed_send -> zero push alerts, batch into next briefing
    if (clue.status === 'handled' || clue.status === 'delayed_send') {
      return 'briefing_batch';
    }

    // Already notified once? NEVER nag a second time!
    if (clue.notifiedAt) {
      return 'silent_tray';
    }

    // Ordinary non-urgent clue -> silent tray
    if (!opts.isUrgentOrStrictOrRedline) {
      return 'silent_tray';
    }

    // In live meeting -> suppress until meeting ends!
    if (opts.inLiveMeeting) {
      this.store.db
        .prepare(
          `INSERT OR REPLACE INTO v1_suppressed_meeting_alerts (clue_id, queued_at) VALUES (?, ?)`,
        )
        .run(clue.id, now);
      clue.notifiedChannel = 'suppress_until_after_meeting';
      this.clues.saveClue(clue);
      return 'suppress_until_after_meeting';
    }

    const settings = this.autonomy.getSettings();
    let channel: InterruptionChannelV1 = 'silent_tray';

    if (opts.isUserAtDesk) {
      channel = 'macos_notification';
      this.onMacNotification?.(clue);
    } else if (settings.workWhileAway) {
      channel = 'feishu_mobile_card';
      const cardId = await this.onFeishuMobileCard?.(clue);
      if (cardId) clue.feishuCardMsgId = cardId;
    } else {
      return 'silent_tray';
    }

    clue.notifiedChannel = channel;
    clue.notifiedAt = now;
    this.clues.saveClue(clue);
    return channel;
  }

  /**
   * Records user presence/open event and triggers `morning_first_open` OR `return_after_30m` ONLY when rules match!
   */
  recordUserOpenOrReturn(nowMs = Date.now()): ProactiveBriefingRecordV1 | null {
    const dayKey = getUtc8DayKey(nowMs);
    const hasMorningToday = Boolean(
      this.store.db
        .prepare(
          `SELECT id FROM v1_proactive_briefings WHERE day_key = ? AND trigger_kind = 'morning_first_open' LIMIT 1`,
        )
        .get(dayKey),
    );

    const awayMs = nowMs - this.lastUserActiveAt;
    this.lastUserActiveAt = nowMs;

    if (!hasMorningToday) {
      return this.generateBriefing('morning_first_open', { nowMs });
    }

    // Return after > 30 minutes away
    if (awayMs > 30 * 60_000) {
      const activeClues = this.clues.listActiveClues();
      const newSinceLastBriefing = activeClues.some((c) => c.updatedAt > this.lastBriefingAt);
      const recentHandled = this.countAutoHandledSince(this.lastBriefingAt);
      if (newSinceLastBriefing || recentHandled > 0) {
        return this.generateBriefing('return_after_30m', { nowMs });
      }
    }

    return null;
  }

  /**
   * Trigger #3: Post-Meeting Briefing (flushes suppressed alerts + summarizes meeting commitments).
   */
  triggerPostMeetingBriefing(
    meeting: MeetingRecordV1,
    nowMs = Date.now(),
  ): ProactiveBriefingRecordV1 {
    return this.generateBriefing('post_meeting', { meeting, nowMs });
  }

  /**
   * Generates one of the 3 sanctioned proactive briefings and posts it into Chief stream.
   */
  generateBriefing(
    trigger: ProactiveBriefingTriggerV1,
    opts: { meeting?: MeetingRecordV1; nowMs?: number } = {},
  ): ProactiveBriefingRecordV1 {
    const now = opts.nowMs ?? Date.now();
    const dayKey = getUtc8DayKey(now);
    const coverageWarning = this.reader.buildCoverageDisclosure(now);

    const activeClues = this.clues.listActiveClues();
    const needsYou = activeClues.filter((c) => c.status === 'needs_you');
    const autoHandledCount = this.countAutoHandledSince(this.lastBriefingAt);

    // Surface open commitments + fyi_owned_module digest items
    const openLoops = this.store.listOpenLoops({ statuses: ['open', 'fulfilled_proposed'] });
    const fyiDigestLoops = openLoops.filter((l) => l.kind === 'fyi_owned_module');
    const actionableLoops = openLoops.filter((l) => l.kind !== 'fyi_owned_module');

    // Flush any alerts suppressed during a meeting
    const suppressedRows = this.store.db
      .prepare(`SELECT clue_id FROM v1_suppressed_meeting_alerts`)
      .all() as Array<{ clue_id: string }>;
    if (trigger === 'post_meeting' && suppressedRows.length > 0) {
      this.store.db.prepare(`DELETE FROM v1_suppressed_meeting_alerts`).run();
    }

    // Daily Proactive Initiation Proposals -> ONLY surfaced once per day in Morning Briefing!
    const surfacedProposalIds: string[] = [];
    const initiationLines: string[] = [];
    if (trigger === 'morning_first_open') {
      const queuedInitiations = this.store.db
        .prepare(
          `SELECT * FROM v1_daily_initiations WHERE status = 'queued_for_morning' ORDER BY created_at ASC LIMIT 5`,
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of queuedInitiations) {
        const id = String(row.id);
        surfacedProposalIds.push(id);
        initiationLines.push(`- [主动提案] ${String(row.title)}（${String(row.suggested_action)}）`);
        this.store.db
          .prepare(
            `UPDATE v1_daily_initiations SET status = 'surfaced_in_morning', surfaced_day_key = ? WHERE id = ?`,
          )
          .run(dayKey, id);
      }
      for (const rp of this.autonomy.listPendingProposals()) {
        initiationLines.push(`- [规则升级提议] ${rp.promptText}`);
      }
    }

    // Recent active claims eligible for Morning Briefing `[撤销]` Undo -> regression eval!
    const undoableClaims: ProactiveBriefingRecordV1['undoableClaims'] = [];
    const usedMemories: UsedMemoryItem[] = [];
    if (trigger === 'morning_first_open') {
      for (const ent of this.store.listEntities().slice(0, 6)) {
        for (const c of this.store.listClaimsForEntity(ent.id).slice(0, 2)) {
          if (undoableClaims.length >= 5) break;
          const summary = `${ent.displayName} · ${c.predicate}: ${c.value}`;
          undoableClaims.push({
            claimId: c.id,
            subjectName: ent.displayName,
            summary,
          });
          usedMemories.push({
            id: c.id,
            kind: 'claim',
            summary,
            trustTier: c.trustTier,
            occurredAt: c.validFrom,
            citations: c.citations.map((ci) =>
              ci.kind === 'code' ? `${ci.anchor.path}:L${ci.anchor.startLine}` : ci.anchor.externalId,
            ),
          });
        }
      }
    }

    const headerLabel =
      trigger === 'morning_first_open'
        ? `早间简报 · ${dayKey}`
        : trigger === 'return_after_30m'
          ? '归来简报（离席期间增量）'
          : `散会简报 · 「${opts.meeting?.title ?? '会议结束'}」`;

    const sections: string[] = [headerLabel];
    if (coverageWarning) {
      sections.push(coverageWarning);
    }

    sections.push(
      `1. 待你拍板：${needsYou.length} 条线索${
        needsYou.length > 0
          ? `（${needsYou
              .slice(0, 3)
              .map((c) => `${c.sessionTitle}·${c.triggerSenderName}`)
              .join('、')}）`
          : ''
      }；分身已静默代办结清：${autoHandledCount} 条。`,
    );

    if (actionableLoops.length > 0) {
      sections.push(
        `2. 未结承诺与待办（${actionableLoops.length} 项）：${actionableLoops
          .slice(0, 3)
          .map((l) => l.summary)
          .join('；')}`,
      );
    }

    if (trigger === 'morning_first_open' && fyiDigestLoops.length > 0) {
      sections.push(
        `3. 负责模块大群旁路提及（未 @你，仅入早报）：${fyiDigestLoops
          .slice(0, 3)
          .map((l) => l.summary)
          .join('；')}`,
      );
    }

    if (trigger === 'post_meeting' && suppressedRows.length > 0) {
      sections.push(`3. 会中为你压住的紧急提醒：共 ${suppressedRows.length} 条，现已释放至上方线索托盘。`);
    }

    if (initiationLines.length > 0) {
      sections.push(`今日集中发起提案（需你批准）：\n${initiationLines.join('\n')}`);
    }

    const content = sections.join('\n');
    const chiefMsg = this.appendChiefMessage({
      role: 'briefing',
      via: 'system',
      content,
      usedMemories,
      createdAt: now,
    });

    const record: ProactiveBriefingRecordV1 = {
      id: `brief_${randomUUID().slice(0, 10)}`,
      trigger,
      dayKey,
      content,
      needsYouCount: needsYou.length,
      autoHandledCount,
      surfacedProposalIds,
      undoableClaims,
      coverageWarning,
      chiefMessageId: chiefMsg.id,
      createdAt: now,
    };

    this.store.db
      .prepare(
        `INSERT INTO v1_proactive_briefings (
          id, trigger_kind, day_key, content, needs_you_count, auto_handled_count,
          surfaced_proposals_json, undoable_claims_json, coverage_warning,
          chief_message_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.trigger,
        record.dayKey,
        record.content,
        record.needsYouCount,
        record.autoHandledCount,
        JSON.stringify(record.surfacedProposalIds),
        JSON.stringify(record.undoableClaims),
        record.coverageWarning ?? null,
        record.chiefMessageId,
        record.createdAt,
      );

    this.lastBriefingAt = now;
    return record;
  }

  /**
   * Morning Briefing per-item `[撤销]` Undo (Blueprint §6.3):
   * Tombstones the wrong claim, re-projects dirty Markdown entity pages, AND automatically
   * appends a permanent `morning_undo_regression` question to `evals/questions.yaml`!
   */
  undoBriefingClaim(opts: {
    briefingId: string;
    claimId: string;
    correctValue?: string;
    nowMs?: number;
  }): { ok: boolean; regressionQuestionId?: string; message: string } {
    const now = opts.nowMs ?? Date.now();
    const claim = this.store.getClaim(opts.claimId);
    if (!claim) {
      return { ok: false, message: '未找到对应记忆条目' };
    }

    const ent = this.store.getEntity(claim.subjectId);
    const subjectName = ent?.displayName ?? claim.subjectId;
    this.reconciler.forgetClaim(claim.id, `morning_briefing_undo:${opts.briefingId}`, now);

    const regQ = this.harness.appendRegressionQuestionFromUndo({
      yamlPath: this.evalYamlPath,
      wrongClaim: claim,
      subjectName,
      correctValue: opts.correctValue,
    });

    const row = this.store.db
      .prepare(`SELECT undoable_claims_json FROM v1_proactive_briefings WHERE id = ?`)
      .get(opts.briefingId) as { undoable_claims_json?: string } | undefined;
    if (row?.undoable_claims_json) {
      const items = JSON.parse(row.undoable_claims_json) as ProactiveBriefingRecordV1['undoableClaims'];
      const updated = items.map((it) =>
        it.claimId === opts.claimId ? { ...it, undone: true } : it,
      );
      this.store.db
        .prepare(`UPDATE v1_proactive_briefings SET undoable_claims_json = ? WHERE id = ?`)
        .run(JSON.stringify(updated), opts.briefingId);
    }

    this.projector.projectAllDirtyEntities(now);
    return {
      ok: true,
      regressionQuestionId: regQ.id,
      message: `已撤销简报记忆「${claim.value}」并自动生成永久回归评测题 ${regQ.id}`,
    };
  }

  listBriefings(limit = 20): ProactiveBriefingRecordV1[] {
    const rows = this.store.db
      .prepare(`SELECT * FROM v1_proactive_briefings ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      trigger: r.trigger_kind as ProactiveBriefingTriggerV1,
      dayKey: String(r.day_key),
      content: String(r.content),
      needsYouCount: Number(r.needs_you_count ?? 0),
      autoHandledCount: Number(r.auto_handled_count ?? 0),
      surfacedProposalIds: JSON.parse(String(r.surfaced_proposals_json ?? '[]')) as string[],
      undoableClaims: JSON.parse(
        String(r.undoable_claims_json ?? '[]'),
      ) as ProactiveBriefingRecordV1['undoableClaims'],
      coverageWarning: r.coverage_warning ? String(r.coverage_warning) : undefined,
      chiefMessageId: String(r.chief_message_id),
      createdAt: Number(r.created_at),
    }));
  }

  listDailyInitiations(): DailyProactiveInitiationProposalV1[] {
    const rows = this.store.db
      .prepare(`SELECT * FROM v1_daily_initiations ORDER BY created_at DESC LIMIT 30`)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      rationale: String(r.rationale),
      suggestedAction: String(r.suggested_action),
      status: r.status as DailyProactiveInitiationProposalV1['status'],
      surfacedDayKey: r.surfaced_day_key ? String(r.surfaced_day_key) : undefined,
      createdAt: Number(r.created_at),
    }));
  }

  private countAutoHandledSince(sinceMs: number): number {
    const row = this.store.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM v1_clues WHERE status = 'handled' AND updated_at > ?`,
      )
      .get(sinceMs) as { cnt: number };
    return Number(row.cnt ?? 0);
  }
}
