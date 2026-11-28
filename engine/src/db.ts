import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { TriggersConfigSchema, loadTriggersConfig } from './config.js';
import { Gate } from './gate.js';
import { parseSocAlertMessage } from './sensors/feishu.js';
import type {
  Card,
  CardButton,
  CardChannel,
  CardDetail,
  CardState,
  CardType,
  DecisionVia,
  EventRecord,
  ExecutionOp,
  FingerprintRecord,
  GrantKind,
  GrantRecord,
  JobRecord,
  JobScenario,
  JobState,
  LedgerOutcome,
  LedgerRecord,
  MeetingRecord,
  PolicyRecord,
  TranscriptEntry,
  TriggersConfig,
  UndoDescriptor,
  UserStateSnapshot,
  WaitRecord,
  WhisperEntry,
} from './types.js';

export function formatDay(ts: number = Date.now()): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export interface CalibrationStats {
  startedAt: number;
  elapsedDays: number;
  totalSamples: number;
  positiveSamples: number;
  positiveRate: number;
}

export interface StyleDiffEntry {
  id: number;
  thread_key: string;
  sender_id?: string;
  original_draft: string;
  edited_draft: string;
  created_at: number;
}

export interface MeetingDetails {
  meeting: ExtendedMeetingRecord | null;
  whispers: WhisperEntry[];
  transcripts: TranscriptEntry[];
  bookmarks: WhisperEntry[];
}

export type ClaimStatus = 'pending' | 'executing' | 'done' | 'cancelled';
export type LedgerRecordKind = 'decision' | 'calibration';
export type MeetingDigestState = 'idle' | 'pending' | 'completed' | 'failed';

export interface ExtendedFingerprintRecord extends FingerprintRecord {
  episode_gen: number;
  fix_attempts: number;
  base_sha: string | null;
  red_locks: Record<string, unknown> | null;
  max_firing_at?: number;
  max_recovered_at?: number;
}

export interface ExtendedMeetingRecord extends MeetingRecord {
  digest_state: MeetingDigestState;
  partial_capture?: boolean;
}

export interface ExtendedLedgerRecord extends LedgerRecord {
  claim_status: ClaimStatus;
  record_kind: LedgerRecordKind;
}

export type StatefulUndoDescriptor = UndoDescriptor & {
  status?: 'pending' | 'undoing' | 'undone' | 'failed' | 'uncertain';
  undo_state?: 'uncertain';
  undo_receipt?: Record<string, unknown>;
};

type SqlRow = Record<string, unknown>;

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class SpyDb {
  private readonly db: DatabaseSync;
  private readonly dbPath: string;
  private readonly socConfigOverride?: TriggersConfig['soc'];
  private txDepth = 0;

  constructor(dbPath: string = ':memory:', opts?: { socConfig?: TriggersConfig['soc'] }) {
    this.dbPath = dbPath;
    this.socConfigOverride = opts?.socConfig;
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cursors (
        source TEXT PRIMARY KEY,
        cursor TEXT,
        updated_at INT
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT,
        ext_id TEXT UNIQUE,
        chat_id TEXT,
        sender_id TEXT,
        kind TEXT,
        fp TEXT,
        score REAL,
        channel TEXT,
        payload TEXT,
        received_at INT
      );

      CREATE TABLE IF NOT EXISTS fingerprints (
        fp TEXT PRIMARY KEY,
        scenario TEXT,
        group_until INT,
        inflight_job TEXT,
        cooldown_until INT,
        hits INT DEFAULT 0,
        first_seen INT,
        last_seen INT,
        payload TEXT,
        recovered_at INT,
        episode_gen INT DEFAULT 0,
        fix_attempts INT DEFAULT 0,
        base_sha TEXT,
        red_locks TEXT
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        scenario TEXT,
        fp TEXT,
        thread_key TEXT,
        service TEXT,
        worktree TEXT,
        state TEXT,
        round INT DEFAULT 0,
        codex_thread TEXT,
        heartbeat_at INT,
        result TEXT,
        created_at INT
      );

      CREATE TABLE IF NOT EXISTS cards (
        thread_key TEXT PRIMARY KEY,
        job_id TEXT,
        type TEXT,
        channel TEXT,
        lines TEXT,
        buttons TEXT,
        links TEXT,
        codex_thread TEXT,
        payload_sha TEXT,
        state TEXT,
        feishu_msg_id TEXT,
        grant_offer INT DEFAULT 0,
        detail TEXT,
        updated_at INT
      );

      CREATE TABLE IF NOT EXISTS ledger (
        id TEXT PRIMARY KEY,
        thread_key TEXT,
        choice TEXT,
        ops TEXT,
        payload_sha TEXT,
        idem_key TEXT UNIQUE,
        via TEXT,
        decided_at INT,
        executed_at INT,
        outcome TEXT,
        receipt TEXT,
        undo TEXT,
        claim_status TEXT DEFAULT 'done',
        record_kind TEXT DEFAULT 'decision'
      );

      CREATE TABLE IF NOT EXISTS grants (
        kind TEXT,
        target TEXT,
        granted_at INT,
        expires_at INT,
        daily_cap INT,
        used_today INT DEFAULT 0,
        used_day TEXT DEFAULT '',
        PRIMARY KEY(kind, target)
      );

      CREATE TABLE IF NOT EXISTS waits (
        job_id TEXT PRIMARY KEY,
        chat_id TEXT,
        after_msg_id TEXT,
        deadline INT,
        nudged INT DEFAULT 0,
        target_user TEXT,
        thread_id TEXT,
        sent_at INT
      );

      CREATE TABLE IF NOT EXISTS policies (
        key TEXT PRIMARY KEY,
        demote INT,
        created_at INT
      );

      CREATE TABLE IF NOT EXISTS attention (
        day TEXT,
        kind TEXT,
        n INT,
        PRIMARY KEY(day, kind)
      );

      CREATE TABLE IF NOT EXISTS user_state (
        k TEXT PRIMARY KEY,
        v TEXT,
        at INT
      );

      CREATE TABLE IF NOT EXISTS metrics (
        thread_key TEXT,
        k TEXT,
        v REAL,
        at INT
      );

      CREATE TABLE IF NOT EXISTS meetings (
        id TEXT PRIMARY KEY,
        cal_event TEXT,
        started_at INT,
        ended_at INT,
        dir TEXT,
        whispers INT DEFAULT 0,
        chat_id TEXT,
        vc_meeting_id TEXT,
        minute_token TEXT,
        active_at INT,
        digest_state TEXT DEFAULT 'idle'
      );

      CREATE TABLE IF NOT EXISTS meeting_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        meeting_id TEXT NOT NULL,
        entry_type TEXT NOT NULL,
        payload TEXT NOT NULL,
        bookmarked INT DEFAULT 0,
        created_at INT NOT NULL
      );
    `);

    // R38 P0-8: Ensure ALL migrated columns exist BEFORE creating indexes that reference them
    // (so original `1d242a7` SQLite databases upgrade cleanly without `no such column: record_kind`)!
    this.ensureColumn('cards', 'grant_offer', 'INT DEFAULT 0');
    this.ensureColumn('cards', 'detail', 'TEXT');
    this.ensureColumn('grants', 'used_day', "TEXT DEFAULT ''");
    this.ensureColumn('fingerprints', 'payload', 'TEXT');
    this.ensureColumn('fingerprints', 'recovered_at', 'INT');
    this.ensureColumn('fingerprints', 'episode_gen', 'INT DEFAULT 0');
    this.ensureColumn('fingerprints', 'fix_attempts', 'INT DEFAULT 0');
    this.ensureColumn('fingerprints', 'base_sha', 'TEXT');
    this.ensureColumn('fingerprints', 'red_locks', 'TEXT');
    this.ensureColumn('ledger', 'claim_status', "TEXT DEFAULT 'done'");
    this.ensureColumn('ledger', 'record_kind', "TEXT DEFAULT 'decision'");
    this.ensureColumn('waits', 'target_user', 'TEXT');
    this.ensureColumn('waits', 'thread_id', 'TEXT');
    this.ensureColumn('waits', 'sent_at', 'INT');
    this.ensureColumn('waits', 'claim_job_id', 'TEXT');
    this.ensureColumn('waits', 'claim_reply_msg_id', 'TEXT');
    this.ensureColumn('waits', 'claimed_at', 'INT');
    this.ensureColumn('meetings', 'chat_id', 'TEXT');
    this.ensureColumn('meetings', 'vc_meeting_id', 'TEXT');
    this.ensureColumn('meetings', 'minute_token', 'TEXT');
    this.ensureColumn('meetings', 'active_at', 'INT');
    this.ensureColumn('meetings', 'digest_state', "TEXT DEFAULT 'idle'");
    this.ensureColumn('meetings', 'partial_capture', 'INT DEFAULT 0');
    this.ensureColumn('fingerprints', 'max_firing_at', 'INT DEFAULT 0');
    this.ensureColumn('fingerprints', 'max_recovered_at', 'INT DEFAULT 0');
    this.ensureColumn('fingerprints', 'episode_event_floor_id', 'INT DEFAULT 0');

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_cards_state_channel ON cards(state, channel, updated_at);
      CREATE INDEX IF NOT EXISTS idx_jobs_state_scenario ON jobs(state, scenario);
      CREATE INDEX IF NOT EXISTS idx_ledger_thread ON ledger(thread_key, decided_at);
      CREATE INDEX IF NOT EXISTS idx_ledger_revision ON ledger(thread_key, payload_sha, record_kind, claim_status);
      CREATE INDEX IF NOT EXISTS idx_metrics_k ON metrics(k, at);
      CREATE INDEX IF NOT EXISTS idx_meeting_entries_meeting ON meeting_entries(meeting_id, entry_type, id);
    `);

    // R33 P0-2 & R37 P1-2: Run all schema-upgrade backfills inside ONE atomic SQLite transaction
    // so a crash or write error mid-repair NEVER leaves half-reopened state!
    this.transaction(() => {
      this.backfillFingerprintCausalTimestampsInTx();

      // R3-22: Backfill legacy Round 2 calibration-only ledger rows so they NEVER block real decisions!
      const calCandidates = this.db
        .prepare(
          `SELECT id, ops FROM ledger
           WHERE COALESCE(record_kind, 'decision') = 'decision'
             AND ops LIKE '%calibration.vote%'`,
        )
        .all() as SqlRow[];
      if (calCandidates.length > 0) {
        const markCal = this.db.prepare(`UPDATE ledger SET record_kind = 'calibration' WHERE id = ?`);
        for (const r of calCandidates) {
          const ops = safeJsonParse<ExecutionOp[]>(r.ops, []);
          if (ops.length > 0 && ops.every((o) => o && o.op === 'calibration.vote')) {
            markCal.run(String(r.id));
          }
        }
      }

      // R4-06: Backfill/release unique `idem_key` on pre-existing cancelled never-executed ledger rows!
      this.releaseCancelledNeverExecutedIdemKeysInTx();
    });
  }

  private resolveSocConfigForBackfill(): {
    active: TriggersConfig['soc'];
    historical: Array<{ cfg: TriggersConfig['soc']; maxEventId: number }>;
  } {
    const maxEvRow = this.db
      .prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM events')
      .get() as SqlRow | undefined;
    const currentMaxEventId = Number(maxEvRow?.max_id ?? 0) || 0;

    const savedCfgRaw = this.getCursor('soc:parser_config');
    let prevSaved: TriggersConfig['soc'] | null = null;
    if (savedCfgRaw) {
      try {
        prevSaved = TriggersConfigSchema.parse({ soc: JSON.parse(savedCfgRaw) }).soc;
      } catch {
        prevSaved = null;
      }
    }

    // R40 P1-09 & R42 P0-08: Persist full `TriggersConfig['soc']` snapshots WITH `maxEventId` applicability ceiling
    // so a retired custom parser (`CLEAR`) NEVER reclassifies events ingested AFTER switching away from that grammar!
    const histSnapRaw = this.getCursor('soc:parser_config_snapshots');
    const snapshotsByKey = new Map<string, { cfg: TriggersConfig['soc']; maxEventId: number }>();
    const upsertSnap = (
      cfg: TriggersConfig['soc'] | null,
      maxEventId: number,
      onlyIfMissing = false,
    ): void => {
      if (!cfg) return;
      const key = JSON.stringify(cfg.parser);
      const existing = snapshotsByKey.get(key);
      if (existing && onlyIfMissing) return;
      snapshotsByKey.set(key, {
        cfg,
        maxEventId: existing ? Math.max(existing.maxEventId, maxEventId) : maxEventId,
      });
    };
    if (histSnapRaw) {
      try {
        const arr = JSON.parse(histSnapRaw) as unknown;
        if (Array.isArray(arr)) {
          for (const item of arr) {
            try {
              if (
                item &&
                typeof item === 'object' &&
                'cfg' in (item as Record<string, unknown>)
              ) {
                const env = item as { cfg: unknown; maxEventId?: unknown };
                const parsedCfg = TriggersConfigSchema.parse({ soc: env.cfg }).soc;
                const snapMaxId =
                  typeof env.maxEventId === 'number' && Number.isFinite(env.maxEventId) && env.maxEventId >= 0
                    ? env.maxEventId
                    : currentMaxEventId;
                upsertSnap(parsedCfg, snapMaxId);
              } else {
                // Legacy R40/R41 snapshot without `maxEventId`: bound at `currentMaxEventId` as of upgrade!
                upsertSnap(TriggersConfigSchema.parse({ soc: item }).soc, currentMaxEventId);
              }
            } catch {
              // ignore invalid snapshot
            }
          }
        }
      } catch {
        // ignore invalid snapshot list
      }
    }
    // `prevSaved` was the active config during the previous session up through `currentMaxEventId`!
    upsertSnap(prevSaved, currentMaxEventId);

    const legacyPatRaw = this.getCursor('soc:parser_recovered_history');
    const legacyPatterns: string[] = [];
    if (legacyPatRaw) {
      try {
        const arr = JSON.parse(legacyPatRaw) as unknown;
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (typeof item === 'string' && item.trim()) legacyPatterns.push(item);
          }
        }
      } catch {
        // ignore
      }
    }

    let active: TriggersConfig['soc'] | null = null;
    if (this.socConfigOverride) {
      active = this.socConfigOverride;
    } else if (prevSaved) {
      active = prevSaved;
    } else if (this.dbPath && this.dbPath !== ':memory:') {
      const candidatePath = join(dirname(this.dbPath), 'triggers.yaml');
      if (existsSync(candidatePath)) {
        try {
          active = loadTriggersConfig(candidatePath).soc;
        } catch {
          active = null;
        }
      }
    }
    if (!active) {
      active = TriggersConfigSchema.parse({}).soc;
    }

    for (const pat of legacyPatterns) {
      upsertSnap({ ...active, parser: { ...active.parser, recovered: pat } }, currentMaxEventId, true);
    }
    upsertSnap(active, currentMaxEventId);

    this.setCursor('soc:parser_config', JSON.stringify(active));
    this.setCursor('soc:parser_config_snapshots', JSON.stringify([...snapshotsByKey.values()]));

    const activeKey = JSON.stringify(active.parser);
    const historical: Array<{ cfg: TriggersConfig['soc']; maxEventId: number }> = [];
    for (const [k, snap] of snapshotsByKey) {
      if (k === activeKey) continue;
      historical.push(snap);
    }
    return { active, historical };
  }

  private backfillFingerprintCausalTimestampsInTx(): void {
    const { active: socCfg, historical: historicalSocCfgs } = this.resolveSocConfigForBackfill();
    const gateHelper = new Gate(this, TriggersConfigSchema.parse({ soc: socCfg }));
    const reclassifiedFalseRecFps = new Set<string>();
    const reclassifiedToRecFps = new Set<string>();
    const reclassifiedRulesToResetWm = new Set<string>();

    const resetFpRecColStmt = this.db.prepare(
      `UPDATE fingerprints SET max_recovered_at = 0 WHERE fp = ?`,
    );
    const ensureReclassifiedFpStmt = this.db.prepare(
      `INSERT OR IGNORE INTO fingerprints
       (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, max_firing_at)
       VALUES (?, 's2_soc', ?, NULL, NULL, 0, ?, ?, ?, NULL, 1, 0, ?)`,
    );

    // Step 0 (R37 P0-2, R38 P1-6 & R39 P1-07/P1-08):
    // - Re-evaluate persisted `soc_recovered` / `soc_recovered_stale` rows while preserving genuine recoveries
    //   ingested under a previously configured custom grammar (`historicalSocCfgs`, P1-08).
    // - Re-evaluate persisted `soc_alert` / `soc_alert_stale` rows whose structured `raw_text` was previously
    //   misclassified as a firing (e.g. `No active alerts, checkout incident resolved` or custom `CLEARED`, P1-07)!
    const rawSocRows = this.db
      .prepare(
        `SELECT id, ext_id, chat_id, kind, fp, payload, received_at FROM events
         WHERE source = 'soc' AND kind IN ('soc_recovered', 'soc_recovered_stale', 'soc_alert', 'soc_alert_stale')
         ORDER BY id ASC`,
      )
      .all() as SqlRow[];
    if (rawSocRows.length > 0) {
      const reclassifyToAlertStmt = this.db.prepare(
        `UPDATE events SET kind = 'soc_alert', fp = ?, score = ?, channel = ?, payload = ? WHERE id = ?`,
      );
      const reclassifyToRecStmt = this.db.prepare(
        `UPDATE events SET kind = 'soc_recovered', fp = ?, score = 6, channel = 'digest', payload = ? WHERE id = ?`,
      );
      for (const sRow of rawSocRows) {
        const curKind = String(sRow.kind ?? '');
        const pObj = safeJsonParse<Record<string, unknown> | null>(sRow.payload, null);
        const rawText = typeof pObj?.raw_text === 'string' ? pObj.raw_text : '';
        const trimmedRaw = rawText.trim();
        if (
          !trimmedRaw ||
          (!trimmedRaw.includes('\n') &&
            trimmedRaw.length < 10 &&
            !/[:：]/.test(trimmedRaw) &&
            !/(?:resolved|recovered|cleared|ok|normal|已恢复|恢复)/i.test(trimmedRaw))
        ) {
          continue;
        }
        const evId = Number(sRow.id ?? 0) || 0;
        const evTs = Number(sRow.received_at ?? pObj?.received_at ?? 0) || 0;
        const chatId = String(sRow.chat_id ?? pObj?.chat_id ?? '');
        const msgId = String(sRow.ext_id ?? pObj?.message_id ?? '');
        const rawMsg = {
          message_id: msgId,
          chat_id: chatId,
          sender_id: 'soc',
          sender_name: 'SOC',
          sender_type: 'bot' as const,
          text: rawText,
          create_time: evTs,
        };
        const reparsed = parseSocAlertMessage(rawMsg, socCfg);
        // R42 P0-08: Only apply historical parser configs whose `maxEventId` covers `evId`!
        const applicableHistCfgs = historicalSocCfgs
          .filter((h) => evId <= h.maxEventId)
          .map((h) => h.cfg);

        if (curKind === 'soc_recovered' || curKind === 'soc_recovered_stale') {
          if (reparsed.recovered) continue;
          // R39 P1-08: Never turn a genuine historical custom recovery (`CLEARED`) into a fake firing on grammar change!
          const recoveredUnderHistorical = applicableHistCfgs.some(
            (hCfg) => parseSocAlertMessage(rawMsg, hCfg).recovered,
          );
          if (recoveredUnderHistorical) continue;

          const mergedAlert = {
            ...reparsed,
            rule_id:
              typeof pObj?.rule_id === 'string' && pObj.rule_id.trim() && pObj.rule_id !== 'UNKNOWN_RULE'
                ? pObj.rule_id
                : reparsed.rule_id,
            service:
              typeof pObj?.service === 'string' && pObj.service.trim() && pObj.service !== 'unknown-service'
                ? pObj.service
                : reparsed.service,
            error:
              typeof pObj?.error === 'string' && pObj.error.trim()
                ? pObj.error
                : reparsed.error,
            received_at: evTs || reparsed.received_at,
          };
          const newFp = gateHelper.computeSocFingerprint(mergedAlert);
          const oldFp = typeof sRow.fp === 'string' ? sRow.fp : '';
          reclassifyToAlertStmt.run(
            newFp,
            mergedAlert.is_p0 ? 18 : 6,
            mergedAlert.is_p0 ? 'interrupt' : 'decide',
            JSON.stringify(mergedAlert),
            evId,
          );
          reclassifiedFalseRecFps.add(newFp);
          resetFpRecColStmt.run(newFp);
          if (oldFp) {
            reclassifiedFalseRecFps.add(oldFp);
            resetFpRecColStmt.run(oldFp);
          }
          const normRule = mergedAlert.rule_id.trim().toLowerCase();
          const normSvc = mergedAlert.service.trim().toLowerCase();
          if (normRule && normRule !== 'unknown_rule' && normSvc && normSvc !== 'unknown-service') {
            reclassifiedRulesToResetWm.add(`soc:rec_wm:${JSON.stringify([normRule, normSvc])}`);
            reclassifiedRulesToResetWm.add(`soc:rec_wm:${normRule}:${normSvc}`);
          }
          ensureReclassifiedFpStmt.run(
            newFp,
            evTs || 1,
            evTs || 1,
            evTs || 1,
            JSON.stringify(mergedAlert),
            evTs,
          );
        } else if (curKind === 'soc_alert' || curKind === 'soc_alert_stale') {
          // R39 P1-07, R40 P1-08 & R41 P1-03: Repair structured OR single-line custom (`[RC_BLOCK_1/checkout] ...`)
          // messages previously misclassified as firings across BOTH active AND historical parser configs!
          const storedRuleOk =
            typeof pObj?.rule_id === 'string' && pObj.rule_id.trim().length > 0 && pObj.rule_id !== 'UNKNOWN_RULE';
          const storedSvcOk =
            typeof pObj?.service === 'string' && pObj.service.trim().length > 0 && pObj.service !== 'unknown-service';
          const matchingRecParsed = [
            reparsed,
            ...applicableHistCfgs.map((hCfg) => parseSocAlertMessage(rawMsg, hCfg)),
          ].find((r) => r.recovered);
          if (!matchingRecParsed) continue;
          const hasRealMessageShape =
            trimmedRaw.includes('\n') ||
            /(?:status|状态|rule|规则|service|服务)\s*[:：]/i.test(trimmedRaw) ||
            (matchingRecParsed.rule_id !== 'UNKNOWN_RULE' && matchingRecParsed.service !== 'unknown-service') ||
            (storedRuleOk && storedSvcOk) ||
            trimmedRaw.length >= 16;
          if (!hasRealMessageShape) continue;

          const mergedRec = {
            ...matchingRecParsed,
            rule_id: storedRuleOk ? String(pObj!.rule_id) : matchingRecParsed.rule_id,
            service: storedSvcOk ? String(pObj!.service) : matchingRecParsed.service,
            error: matchingRecParsed.error,
            received_at: evTs || matchingRecParsed.received_at,
          };
          const newRecFp = gateHelper.computeSocFingerprint(mergedRec);
          const oldFp = typeof sRow.fp === 'string' ? sRow.fp : '';
          reclassifyToRecStmt.run(newRecFp, JSON.stringify(mergedRec), evId);
          if (oldFp) reclassifiedToRecFps.add(oldFp);
          reclassifiedToRecFps.add(newRecFp);
        }
      }
      for (const wmKey of reclassifiedRulesToResetWm) {
        this.db.prepare('DELETE FROM cursors WHERE source = ?').run(wmKey);
      }
    }

    // Step 1 (R36 P1-3, R37 P0-4 & R38 P0-3/P0-4/P0-5):
    // Replay ALL SOC events (`soc_alert`, `soc_alert_stale`, `soc_recovered`, `soc_recovered_stale`) in exact
    // SQLite ingestion order (`id ASC`):
    // - Revives `soc_alert_stale` victims whose suppressing false recovery or erroneous parent watermark was removed (R38 P0-4)!
    // - Marks rejected older/ambiguous recoveries as `soc_recovered_stale` so restart NEVER treats them as authoritative (R38 P0-5)!
    // - Clears erroneous parent `soc:rec_wm:*` cursors when replay yields `0` (R38 P0-3)!
    // R41 P0-06: Migrate legacy `soc:rec_wm:<rule>:<svc>` cursors to unambiguous JSON-tuple keys
    // (`soc:rec_wm:["<rule>","<svc>"]`), deleting ambiguous multi-colon legacy keys!
    const legacyWmRows = this.db
      .prepare("SELECT source, cursor, updated_at FROM cursors WHERE source LIKE 'soc:rec_wm:%'")
      .all() as SqlRow[];
    for (const lRow of legacyWmRows) {
      const src = String(lRow.source ?? '');
      const suffix = src.slice('soc:rec_wm:'.length);
      if (suffix.startsWith('[')) continue;
      this.db.prepare('DELETE FROM cursors WHERE source = ?').run(src);
      const parts = suffix.split(':');
      if (parts.length === 2 && parts[0] && parts[1]) {
        const tupleKey = `soc:rec_wm:${JSON.stringify([parts[0], parts[1]])}`;
        const curVal = Number(lRow.cursor ?? '0') || 0;
        const existingTupleVal = Number(this.getCursor(tupleKey) ?? '0') || 0;
        if (curVal > existingTupleVal) {
          this.setCursor(tupleKey, String(curVal), Number(lRow.updated_at ?? curVal) || curVal);
        }
      }
    }

    // R41 P0-05, R42 P0-05, R42 P1-02 & R42 P1-03:
    // - Pre-load `fingerprints.max_firing_at` for `s2_soc` rows without `soc_alert_stale` contamination.
    // - Apply `max_firing_at` ONLY when it exceeds all retained alert events for `fp` AND ONLY at `fp`'s final
    //   retained alert event (`lastAlertEventIdByFp`), so future firings (`A@300`) are NEVER imported into `A@100` (`42-P1-02`),
    //   while unrepresented ceilings (`400 > 100`) update BOTH `activeMaxByFp` and `activeByRuleSvc` (`42-P0-05`)!
    // - Track `eventsSeenRuleSvcKeys` strictly from `orderedSocEvents` so empty-event tuples retain valid `soc:rec_wm` (`42-P1-03`)!
    const fpMaxFiringColByFp = new Map<string, number>();
    const preReplayFpRows = this.db
      .prepare("SELECT fp, payload, max_firing_at, recovered_at FROM fingerprints WHERE scenario = 's2_soc'")
      .all() as SqlRow[];
    const staleAlertCheckStmt = this.db.prepare(
      "SELECT 1 FROM events WHERE source = 'soc' AND kind = 'soc_alert_stale' AND fp = ? LIMIT 1",
    );
    const hasAlertEvCheckStmt = this.db.prepare(
      "SELECT 1 FROM events WHERE source = 'soc' AND kind = 'soc_alert' AND fp = ? LIMIT 1",
    );

    const orderedSocEvents = this.db
      .prepare(
        `SELECT id, kind, fp, payload, received_at FROM events
         WHERE source = 'soc' AND kind IN ('soc_alert', 'soc_alert_stale', 'soc_recovered', 'soc_recovered_stale')
         ORDER BY id ASC`,
      )
      .all() as SqlRow[];
    const maxRetainedAlertTsByFp = new Map<string, number>();
    const lastAlertEventIdByFp = new Map<string, number>();
    for (const ev of orderedSocEvents) {
      const k = String(ev.kind ?? '');
      if (k !== 'soc_alert' && k !== 'soc_alert_stale') continue;
      const eFp = typeof ev.fp === 'string' ? ev.fp : '';
      if (!eFp) continue;
      const eId = Number(ev.id ?? 0) || 0;
      const eP = safeJsonParse<Record<string, unknown> | null>(ev.payload, null);
      const eTs = Number(ev.received_at ?? eP?.received_at ?? 0) || 0;
      if (eTs > (maxRetainedAlertTsByFp.get(eFp) ?? 0)) {
        maxRetainedAlertTsByFp.set(eFp, eTs);
      }
      if (eId > (lastAlertEventIdByFp.get(eFp) ?? 0)) {
        lastAlertEventIdByFp.set(eFp, eId);
      }
    }

    const setEvKindStmt = this.db.prepare(`UPDATE events SET kind = ? WHERE id = ?`);
    const activeByRuleSvc = new Map<string, Map<string, number>>();
    const maxSeenFiringByRuleSvc = new Map<string, number>();
    const activeMaxByFp = new Map<string, number>();
    const fpRecoveredMaxAt = new Map<string, number>();
    const simulatedWmByRuleSvc = new Map<string, number>();
    const simulatedWmMaxIdByRuleSvc = new Map<string, number>();
    const eventsSeenRuleSvcKeys = new Set<string>();
    const staleReclassifiedFps = new Set<string>();
    const rejectedRecFps = new Set<string>();
    const rejectedRecRuleSvcs = new Set<string>();
    const currentEpisodeAlertsByFp = new Map<string, Array<{ id: number; ts: number }>>();
    const lastClosingRecByFp = new Map<string, { id: number; ts: number }>();
    const closedEpisodeCountByFp = new Map<string, number>();
    const revivedIdsByFp = new Map<string, number[]>();

    for (const pfRow of preReplayFpRows) {
      const pFp = String(pfRow.fp ?? '');
      const fMax = Number(pfRow.max_firing_at ?? 0) || 0;
      if (!pFp || fMax <= 0 || staleAlertCheckStmt.get(pFp)) continue;
      fpMaxFiringColByFp.set(pFp, fMax);
      const pObj = safeJsonParse<Record<string, unknown> | null>(pfRow.payload, null);
      const pr = typeof pObj?.rule_id === 'string' ? pObj.rule_id.trim().toLowerCase() : '';
      const ps = typeof pObj?.service === 'string' ? pObj.service.trim().toLowerCase() : '';
      if (pr && pr !== 'unknown_rule' && ps && ps !== 'unknown-service' && !hasAlertEvCheckStmt.get(pFp)) {
        const rsTuple = JSON.stringify([pr, ps]);
        maxSeenFiringByRuleSvc.set(rsTuple, Math.max(maxSeenFiringByRuleSvc.get(rsTuple) ?? 0, fMax));
        if (pfRow.recovered_at === null || pfRow.recovered_at === undefined) {
          activeMaxByFp.set(pFp, Math.max(activeMaxByFp.get(pFp) ?? 0, fMax));
          let fpMap = activeByRuleSvc.get(rsTuple);
          if (!fpMap) {
            fpMap = new Map<string, number>();
            activeByRuleSvc.set(rsTuple, fpMap);
          }
          fpMap.set(pFp, Math.max(fpMap.get(pFp) ?? 0, fMax));
        }
      }
    }

    for (const ev of orderedSocEvents) {
      const evId = Number(ev.id ?? 0) || 0;
      let evKind = String(ev.kind ?? '');
      const evFp = typeof ev.fp === 'string' ? ev.fp : '';
      const evP = safeJsonParse<Record<string, unknown> | null>(ev.payload, null);
      const rawRule = typeof evP?.rule_id === 'string' ? evP.rule_id.trim() : '';
      const rawSvc = typeof evP?.service === 'string' ? evP.service.trim() : '';
      const normRule = rawRule.toLowerCase();
      const normSvc = rawSvc.toLowerCase();
      const evTs = Number(ev.received_at ?? evP?.received_at ?? 0) || 0;
      const hasValidRuleSvc =
        Boolean(normRule) &&
        normRule !== 'unknown_rule' &&
        Boolean(normSvc) &&
        normSvc !== 'unknown-service';
      const rsKey = hasValidRuleSvc ? JSON.stringify([normRule, normSvc]) : '';
      if (rsKey) eventsSeenRuleSvcKeys.add(rsKey);

      if (evKind === 'soc_alert' || evKind === 'soc_alert_stale') {
        const curWm = rsKey ? (simulatedWmByRuleSvc.get(rsKey) ?? 0) : 0;
        const curFpRec = evFp ? (fpRecoveredMaxAt.get(evFp) ?? 0) : 0;
        const causalFloor = Math.max(curWm, curFpRec);
        if (evTs > 0 && causalFloor > 0 && evTs < causalFloor) {
          if (evKind !== 'soc_alert_stale') {
            setEvKindStmt.run('soc_alert_stale', evId);
          }
          if (evFp) staleReclassifiedFps.add(evFp);
          continue;
        }
        // R38 P0-4 & R39 P0-10/P1-01: Revive former `soc_alert_stale` victim and track its ID per active episode!
        if (evKind === 'soc_alert_stale') {
          setEvKindStmt.run('soc_alert', evId);
          evKind = 'soc_alert';
          if (evFp) {
            const revList = revivedIdsByFp.get(evFp) ?? [];
            revList.push(evId);
            revivedIdsByFp.set(evFp, revList);
            ensureReclassifiedFpStmt.run(
              evFp,
              evTs || 1,
              evTs || 1,
              evTs || 1,
              evP ? JSON.stringify(evP) : null,
              evTs,
            );
          }
        }
        const fColMax = evFp ? (fpMaxFiringColByFp.get(evFp) ?? 0) : 0;
        const unrepresentedColMax =
          evFp &&
          evId === lastAlertEventIdByFp.get(evFp) &&
          fColMax > (maxRetainedAlertTsByFp.get(evFp) ?? 0)
            ? fColMax
            : 0;
        const effectiveAlertTs = Math.max(evTs, unrepresentedColMax);
        if (evFp) {
          activeMaxByFp.set(evFp, Math.max(activeMaxByFp.get(evFp) ?? 0, effectiveAlertTs));
          const curEp = currentEpisodeAlertsByFp.get(evFp) ?? [];
          curEp.push({ id: evId, ts: evTs });
          currentEpisodeAlertsByFp.set(evFp, curEp);
        }
        if (rsKey) {
          maxSeenFiringByRuleSvc.set(
            rsKey,
            Math.max(maxSeenFiringByRuleSvc.get(rsKey) ?? 0, effectiveAlertTs),
          );
          if (evFp) {
            let fpMap = activeByRuleSvc.get(rsKey);
            if (!fpMap) {
              fpMap = new Map<string, number>();
              activeByRuleSvc.set(rsKey, fpMap);
            }
            fpMap.set(evFp, Math.max(fpMap.get(evFp) ?? 0, effectiveAlertTs));
          }
        }
      } else if (evKind === 'soc_recovered' || evKind === 'soc_recovered_stale') {
        const evErr = typeof evP?.error === 'string' ? evP.error.trim() : '';
        if (evErr) {
          const prevActiveMax = evFp ? (activeMaxByFp.get(evFp) ?? 0) : 0;
          // R38 P0-5 & R40 P0-09: Reject out-of-order older OR undated (`evTs <= 0`) recovery on a dated active episode!
          if (prevActiveMax > 0 && (evTs <= 0 || evTs < prevActiveMax)) {
            if (evKind !== 'soc_recovered_stale') {
              setEvKindStmt.run('soc_recovered_stale', evId);
            }
            if (evFp) rejectedRecFps.add(evFp);
            if (rsKey) rejectedRecRuleSvcs.add(rsKey);
            continue;
          }
          if (evKind !== 'soc_recovered') {
            setEvKindStmt.run('soc_recovered', evId);
          }
          if (evFp) {
            const wasActive = activeMaxByFp.has(evFp);
            activeMaxByFp.delete(evFp);
            fpRecoveredMaxAt.set(evFp, Math.max(fpRecoveredMaxAt.get(evFp) ?? 0, evTs));
            activeByRuleSvc.get(rsKey)?.delete(evFp);
            currentEpisodeAlertsByFp.delete(evFp);
            lastClosingRecByFp.set(evFp, { id: evId, ts: evTs });
            if (wasActive) {
              closedEpisodeCountByFp.set(evFp, (closedEpisodeCountByFp.get(evFp) ?? 0) + 1);
            }
            revivedIdsByFp.delete(evFp);
          }
        } else if (rsKey && evTs > 0) {
          const fpMap = activeByRuleSvc.get(rsKey);
          const activeCount = fpMap ? fpMap.size : 0;
          const maxHistFiringForRs = maxSeenFiringByRuleSvc.get(rsKey) ?? 0;
          // R40 P0-04 & R42 P0-05: Reject error-less recovery whenever ambiguous (`activeCount > 1`) OR older than
          // ANY seen/durable firing ceiling (`evTs < maxHistFiringForRs`)!
          if (activeCount > 1 || (maxHistFiringForRs > 0 && evTs < maxHistFiringForRs)) {
            if (evKind !== 'soc_recovered_stale') {
              setEvKindStmt.run('soc_recovered_stale', evId);
            }
            if (evFp) rejectedRecFps.add(evFp);
            rejectedRecRuleSvcs.add(rsKey);
            continue;
          }
          if (fpMap && activeCount === 1) {
            const [[onlyFp, onlyMaxTs]] = [...fpMap.entries()] as [[string, number]];
            if (onlyMaxTs > 0 && evTs < onlyMaxTs) {
              if (evKind !== 'soc_recovered_stale') {
                setEvKindStmt.run('soc_recovered_stale', evId);
              }
              if (evFp) rejectedRecFps.add(evFp);
              rejectedRecFps.add(onlyFp);
              rejectedRecRuleSvcs.add(rsKey);
              continue;
            }
            const wasActive = activeMaxByFp.has(onlyFp);
            fpMap.delete(onlyFp);
            activeMaxByFp.delete(onlyFp);
            fpRecoveredMaxAt.set(onlyFp, Math.max(fpRecoveredMaxAt.get(onlyFp) ?? 0, evTs));
            currentEpisodeAlertsByFp.delete(onlyFp);
            lastClosingRecByFp.set(onlyFp, { id: evId, ts: evTs });
            if (wasActive) {
              closedEpisodeCountByFp.set(onlyFp, (closedEpisodeCountByFp.get(onlyFp) ?? 0) + 1);
            }
            revivedIdsByFp.delete(onlyFp);
          }
          if (evKind !== 'soc_recovered') {
            setEvKindStmt.run('soc_recovered', evId);
          }
          if (evFp) {
            fpRecoveredMaxAt.set(evFp, Math.max(fpRecoveredMaxAt.get(evFp) ?? 0, evTs));
          }
          const nextWm = Math.max(simulatedWmByRuleSvc.get(rsKey) ?? 0, evTs);
          simulatedWmByRuleSvc.set(rsKey, nextWm);
          simulatedWmMaxIdByRuleSvc.set(rsKey, Math.max(simulatedWmMaxIdByRuleSvc.get(rsKey) ?? 0, evId));
        } else {
          // R40 P0-06, P0-09 & R42 P0-04: Error-less recovery missing valid `(rule_id, service)` OR undated (`evTs <= 0`)
          // has ZERO causal authority -> mark `soc_recovered_stale` and record rejection so undated P0s reopen!
          if (evKind !== 'soc_recovered_stale') {
            setEvKindStmt.run('soc_recovered_stale', evId);
          }
          if (evFp) rejectedRecFps.add(evFp);
          if (rsKey) rejectedRecRuleSvcs.add(rsKey);
        }
      }
    }

    // R38 P0-3, R41 P0-06 & R42 P1-03: Clear `(rule_id, service)` watermarks ONLY for tuples that had retained events
    // replayed in `orderedSocEvents` (`eventsSeenRuleSvcKeys`), preserving genuine watermarks when event history is empty!
    for (const rsKey of eventsSeenRuleSvcKeys) {
      this.db.prepare('DELETE FROM cursors WHERE source = ?').run(`soc:rec_wm:${rsKey}`);
    }
    for (const [rsKey, wmTs] of simulatedWmByRuleSvc) {
      if (wmTs > 0) {
        const parsedPair = safeJsonParse<[string, string] | null>(rsKey, null);
        if (Array.isArray(parsedPair) && parsedPair[0] && parsedPair[1]) {
          this.recordRuleServiceRecoveryWatermark(parsedPair[0], parsedPair[1], wmTs, wmTs);
        }
      }
    }

    const allRecEvents = this.db
      .prepare(
        `SELECT id, payload, received_at FROM events
         WHERE source = 'soc' AND kind = 'soc_recovered'
         ORDER BY id ASC`,
      )
      .all() as SqlRow[];

    // Step 2: Reconcile ALL SOC-relevant `fingerprints` rows against `events`, `jobs`, and `cards`!
    const candidates = this.db
      .prepare(
        `SELECT fp, payload, group_until, inflight_job, cooldown_until, hits, episode_gen, episode_event_floor_id,
                first_seen, last_seen, recovered_at, max_firing_at, max_recovered_at
         FROM fingerprints
         WHERE scenario = 's2_soc'
            OR group_until IS NOT NULL
            OR inflight_job IS NOT NULL
            OR recovered_at IS NOT NULL`,
      )
      .all() as SqlRow[];
    if (candidates.length === 0) return;

    const alertEvsByFpStmt = this.db.prepare(
      `SELECT id, payload, received_at FROM events
       WHERE source = 'soc' AND kind = 'soc_alert' AND fp = ?
       ORDER BY id ASC`,
    );
    const staleEvExistsStmt = this.db.prepare(
      `SELECT 1 FROM events WHERE source = 'soc' AND kind = 'soc_alert_stale' AND fp = ? LIMIT 1`,
    );
    const staleRecEvExistsStmt = this.db.prepare(
      `SELECT 1 FROM events WHERE source = 'soc' AND kind = 'soc_recovered_stale' AND fp = ? LIMIT 1`,
    );
    const anySocEvByFpStmt = this.db.prepare(
      `SELECT payload FROM events WHERE source = 'soc' AND fp = ? ORDER BY id DESC LIMIT 1`,
    );
    const maxRecEvStmt = this.db.prepare(
      `SELECT MAX(received_at) AS max_ts, MAX(id) AS max_id FROM events
       WHERE source = 'soc' AND kind = 'soc_recovered' AND fp = ?`,
    );
    const jobsByFpStmt = this.db.prepare(
      `SELECT id, state, result FROM jobs WHERE scenario = 's2_soc' AND fp = ?`,
    );
    const updateFpStmt = this.db.prepare(
      `UPDATE fingerprints
       SET max_firing_at = MAX(COALESCE(max_firing_at, 0), ?),
           max_recovered_at = ?,
           episode_event_floor_id = CASE WHEN ? > 0 THEN ? ELSE COALESCE(episode_event_floor_id, 0) END
       WHERE fp = ?`,
    );
    const updateFpWithPayloadStmt = this.db.prepare(
      `UPDATE fingerprints
       SET payload = ?,
           max_firing_at = MAX(COALESCE(max_firing_at, 0), ?),
           max_recovered_at = ?,
           episode_event_floor_id = CASE WHEN ? > 0 THEN ? ELSE COALESCE(episode_event_floor_id, 0) END
       WHERE fp = ?`,
    );
    const markStaleFpRecoveredStmt = this.db.prepare(
      `UPDATE fingerprints
       SET inflight_job = NULL, group_until = NULL, recovered_at = COALESCE(recovered_at, ?),
           max_recovered_at = MAX(COALESCE(max_recovered_at, 0), ?)
       WHERE fp = ?`,
    );
    const reopenFpStmt = this.db.prepare(
      `UPDATE fingerprints
       SET payload = COALESCE(?, payload),
           recovered_at = NULL,
           cooldown_until = NULL,
           episode_gen = ?,
           fix_attempts = 0,
           group_until = COALESCE(group_until, CASE WHEN inflight_job IS NULL THEN ? ELSE NULL END),
           max_firing_at = MAX(COALESCE(max_firing_at, 0), ?),
           max_recovered_at = ?,
           episode_event_floor_id = CASE WHEN ? > 0 THEN ? ELSE COALESCE(episode_event_floor_id, 0) END
       WHERE fp = ?`,
    );
    const getCardRawStmt = this.db.prepare(`SELECT state, detail FROM cards WHERE thread_key = ?`);
    const collapseFalseRecCardStmt = this.db.prepare(
      `UPDATE cards SET state = 'collapsed' WHERE thread_key = ? AND state = 'open'`,
    );
    const updateQueuedJobResultStmt = this.db.prepare(
      `UPDATE jobs SET result = ? WHERE id = ? AND state = 'queued'`,
    );
    const cancelStaleRecJobStmt = this.db.prepare(
      `UPDATE jobs SET state = 'cancelled' WHERE id = ? AND state = 'queued'`,
    );

    for (const row of candidates) {
      const fp = String(row.fp);
      const prevMaxFiringCol = Number(row.max_firing_at ?? 0) || 0;
      const hadRejectedRecEv = Boolean(staleRecEvExistsStmt.get(fp)) || rejectedRecFps.has(fp);
      const activeReplayAlerts = currentEpisodeAlertsByFp.get(fp) ?? [];
      const storedFloorId = Number(row.episode_event_floor_id ?? 0) || 0;
      const currentEpisodeGen = Number(row.episode_gen ?? 0) || 0;
      const payloadObj = safeJsonParse<Record<string, unknown> | null>(row.payload, null);
      const payloadReceivedAt =
        payloadObj && typeof payloadObj.received_at === 'number' && Number.isFinite(payloadObj.received_at)
          ? payloadObj.received_at
          : 0;

      const alertEvRows = alertEvsByFpStmt.all(fp) as SqlRow[];
      let alertEvMax = 0;
      let maxAlertEventId = 0;
      let inferredRuleId = typeof payloadObj?.rule_id === 'string' ? payloadObj.rule_id.trim().toLowerCase() : '';
      let inferredSvc = typeof payloadObj?.service === 'string' ? payloadObj.service.trim().toLowerCase() : '';
      for (const evRow of alertEvRows) {
        const ts = Number(evRow.received_at ?? 0) || 0;
        const eid = Number(evRow.id ?? 0) || 0;
        if (ts > alertEvMax) alertEvMax = ts;
        if (eid > maxAlertEventId) maxAlertEventId = eid;
        if (!inferredRuleId || !inferredSvc) {
          const evObj = safeJsonParse<Record<string, unknown> | null>(evRow.payload, null);
          if (!inferredRuleId && typeof evObj?.rule_id === 'string') {
            inferredRuleId = evObj.rule_id.trim().toLowerCase();
          }
          if (!inferredSvc && typeof evObj?.service === 'string') {
            inferredSvc = evObj.service.trim().toLowerCase();
          }
        }
      }
      if (!inferredRuleId || !inferredSvc) {
        const fallbackEv = anySocEvByFpStmt.get(fp) as SqlRow | undefined;
        if (fallbackEv) {
          const fbObj = safeJsonParse<Record<string, unknown> | null>(fallbackEv.payload, null);
          if (!inferredRuleId && typeof fbObj?.rule_id === 'string') {
            inferredRuleId = fbObj.rule_id.trim().toLowerCase();
          }
          if (!inferredSvc && typeof fbObj?.service === 'string') {
            inferredSvc = fbObj.service.trim().toLowerCase();
          }
        }
      }

      const rsLookupKey =
        inferredRuleId && inferredSvc ? JSON.stringify([inferredRuleId, inferredSvc]) : '';
      const hadRejectedRecForEpisode =
        hadRejectedRecEv || (rsLookupKey !== '' && rejectedRecRuleSvcs.has(rsLookupKey));
      const suppressFalseStoredRec =
        reclassifiedFalseRecFps.has(fp) ||
        hadRejectedRecEv ||
        (hadRejectedRecForEpisode && activeReplayAlerts.length > 0);
      const prevMaxRecCol = suppressFalseStoredRec
        ? 0
        : Number(row.max_recovered_at ?? 0) || 0;

      const jobRows = jobsByFpStmt.all(fp) as SqlRow[];
      let jobFiringMax = 0;
      let jobRecMax = 0;
      for (const jRow of jobRows) {
        const resObj = safeJsonParse<Record<string, unknown> | null>(jRow.result, null);
        const pw = resObj?.pending_work as Record<string, unknown> | undefined;
        const pwAlert = pw?.alert as Record<string, unknown> | undefined;
        const pwAt =
          pwAlert && typeof pwAlert.received_at === 'number' && Number.isFinite(pwAlert.received_at)
            ? pwAlert.received_at
            : 0;
        if (pw?.kind === 's2_soc_recovered' && pwAt > jobRecMax) {
          if (!suppressFalseStoredRec) {
            jobRecMax = pwAt;
          }
        } else if (pw?.kind === 's2_soc' && pwAt > jobFiringMax) {
          jobFiringMax = pwAt;
        }
      }

      const nextMaxFiring = Math.max(prevMaxFiringCol, payloadReceivedAt, alertEvMax, jobFiringMax);

      let nextMaxRecovered = prevMaxRecCol;
      const recEvRow = maxRecEvStmt.get(fp) as SqlRow | undefined;
      const recEvMax = Number(recEvRow?.max_ts ?? 0) || 0;
      const maxGenuineRecId = Math.max(
        Number(recEvRow?.max_id ?? 0) || 0,
        rsLookupKey ? (simulatedWmMaxIdByRuleSvc.get(rsLookupKey) ?? 0) : 0,
      );
      const ruleSvcWm =
        inferredRuleId && inferredSvc
          ? this.getRuleServiceRecoveryWatermark(inferredRuleId, inferredSvc)
          : 0;
      nextMaxRecovered = Math.max(nextMaxRecovered, recEvMax, jobRecMax);

      if (
        nextMaxRecovered === 0 &&
        !suppressFalseStoredRec &&
        row.recovered_at !== null &&
        row.recovered_at !== undefined
      ) {
        if (inferredRuleId && inferredSvc) {
          for (const ev of allRecEvents) {
            const evP = safeJsonParse<Record<string, unknown> | null>(ev.payload, null);
            const evRule = typeof evP?.rule_id === 'string' ? evP.rule_id.trim().toLowerCase() : '';
            const evSvc = typeof evP?.service === 'string' ? evP.service.trim().toLowerCase() : '';
            const evTs = Number(ev.received_at ?? evP?.received_at ?? 0) || 0;
            if (evRule === inferredRuleId && evSvc === inferredSvc && evTs > nextMaxRecovered) {
              nextMaxRecovered = evTs;
            }
          }
        }
        const rawRecoveredAt = Number(row.recovered_at ?? 0) || 0;
        if (
          nextMaxRecovered === 0 &&
          rawRecoveredAt > 0 &&
          (nextMaxFiring === 0 ||
            (rawRecoveredAt >= nextMaxFiring && rawRecoveredAt / Math.max(1, nextMaxFiring) < 1000))
        ) {
          nextMaxRecovered = rawRecoveredAt;
        }
      }

      const effectiveRecFloor = Math.max(nextMaxRecovered, ruleSvcWm);
      const postFloorAlertRows = alertEvRows.filter(
        (r) => !(effectiveRecFloor > 0 && (Number(r.received_at ?? 0) || 0) < effectiveRecFloor),
      );
      const closingRec = lastClosingRecByFp.get(fp);
      const existingCardRow = getCardRawStmt.get(`soc:${fp}`) as SqlRow | undefined;
      const rawCardDetail = existingCardRow
        ? safeJsonParse<Record<string, unknown> | null>(existingCardRow.detail, null)
        : null;

      // R38 P1-3 & R39 P1-02/P1-03/P1-04/P1-07: Retire active `fp` whenever causal `id ASC` replay closed `fp`
      // with ZERO subsequent active firings (including equal-timestamp `A@300 -> R@300 -> delayed A@200`,
      // parent-reopened `false@200 + genuine@200`, or newly reclassified `checkout incident resolved` / `CLEARED`),
      // AND collapse any open unrecovered card so `listUnsentOpenInterruptCards()` never delivers a retired interrupt!
      const shouldRetireClosedFp =
        (row.recovered_at === null || row.recovered_at === undefined) &&
        activeReplayAlerts.length === 0 &&
        ((staleReclassifiedFps.has(fp) &&
          postFloorAlertRows.length === 0 &&
          effectiveRecFloor > 0 &&
          payloadReceivedAt < effectiveRecFloor) ||
          ((closingRec !== undefined || reclassifiedToRecFps.has(fp)) &&
            (reclassifiedToRecFps.has(fp) ||
              (payloadReceivedAt <= (closingRec?.ts ?? effectiveRecFloor) &&
                jobFiringMax <= (closingRec?.ts ?? effectiveRecFloor)))));

      if (shouldRetireClosedFp) {
        const retireTs = closingRec?.ts || effectiveRecFloor || 1;
        markStaleFpRecoveredStmt.run(retireTs, retireTs, fp);
        for (const jRow of jobRows) {
          if (String(jRow.state) === 'queued') {
            cancelStaleRecJobStmt.run(String(jRow.id));
          }
        }
        if (
          existingCardRow &&
          String(existingCardRow.state) === 'open' &&
          rawCardDetail?.alert_recovered !== true
        ) {
          this.cancelPendingDecisions(`soc:${fp}`, '告警已自动恢复');
          const updRet = this.updateCardState(
            `soc:${fp}`,
            'collapsed',
            {
              alert_recovered: true,
              collapse_reason: '告警已自动恢复',
              recovered_at: retireTs,
            },
            retireTs,
          );
          if (updRet.updated && updRet.card?.feishu_msg_id) {
            this.enqueueStartupCompensatingPatchInTx(updRet.card.feishu_msg_id, updRet.card, retireTs);
          }
        }
        continue;
      }

      // R39 P1-05 & R40 P1-06: Repair parent `27d088c`'s Generation-2 -> Generation-3 over-increment & false card collapse,
      // counting ONLY post-recovery non-cancelled firing jobs (`postRecFiringJobCount === 0`) so Gen-1 jobs never block repair!
      let repairedCurrentEpisodeGen = currentEpisodeGen;
      if (
        (row.recovered_at === null || row.recovered_at === undefined) &&
        storedFloorId > 0 &&
        row.group_until !== null &&
        row.group_until !== undefined &&
        (row.inflight_job === null || row.inflight_job === undefined) &&
        (row.cooldown_until === null || row.cooldown_until === undefined) &&
        existingCardRow &&
        String(existingCardRow.state) === 'collapsed' &&
        rawCardDetail?.alert_recovered === true &&
        !rawCardDetail?.collapse_reason
      ) {
        const rawCardGen =
          typeof rawCardDetail.recovery_gen === 'number'
            ? rawCardDetail.recovery_gen
            : typeof rawCardDetail.episode_gen === 'number'
              ? rawCardDetail.episode_gen
              : 1;
        const postRecFiringJobCount = jobRows.filter((j) => {
          if (String(j.state) === 'cancelled') return false;
          if (String(j.id).startsWith('s2_rec_')) return false;
          const rObj = safeJsonParse<Record<string, unknown> | null>(j.result, null);
          const pw = rObj?.pending_work as Record<string, unknown> | undefined;
          if (pw?.kind === 's2_soc_recovered') return false;
          const pwGen = typeof pw?.episodeGen === 'number' ? pw.episodeGen : 0;
          return pwGen > rawCardGen;
        }).length;
        if (currentEpisodeGen === rawCardGen + 2 && postRecFiringJobCount === 0) {
          repairedCurrentEpisodeGen = rawCardGen + 1;
          this.db
            .prepare('UPDATE fingerprints SET episode_gen = ? WHERE fp = ?')
            .run(repairedCurrentEpisodeGen, fp);
          this.db
            .prepare("UPDATE cards SET state = 'open' WHERE thread_key = ?")
            .run(`soc:${fp}`);
        }
      }

      const existingCardDetail =
        existingCardRow && String(existingCardRow.state) === 'open' ? rawCardDetail : null;
      const hasOpenFalseRecoveryCard = existingCardDetail?.alert_recovered === true;
      const cardRecordedGen =
        typeof existingCardDetail?.recovery_gen === 'number'
          ? existingCardDetail.recovery_gen
          : typeof existingCardDetail?.episode_gen === 'number'
            ? existingCardDetail.episode_gen
            : 1;
      const hasIncompletePriorReopen =
        (row.recovered_at === null || row.recovered_at === undefined) &&
        nextMaxFiring > effectiveRecFloor &&
        ((row.group_until !== null &&
          row.group_until !== undefined &&
          row.cooldown_until !== null &&
          row.cooldown_until !== undefined) ||
          (hasOpenFalseRecoveryCard &&
            storedFloorId === 0 &&
            repairedCurrentEpisodeGen <= cardRecordedGen));

      // R38 P1-2, R35 P0-2, R39 P1-01 & R40 P0-08: `hasUnclosedRevivedAlerts` ONLY triggers `reopenFalseRecovery`
      // when `fp` was CLOSED (`row.recovered_at !== null`) — NEVER on an already-active episode (which would
      // advance `episode_gen` and reset the hard 2-attempt repair budget `fix_attempts`)!
      const activeRevivedIds = revivedIdsByFp.get(fp) ?? [];
      const isCurrentlyClosed = row.recovered_at !== null && row.recovered_at !== undefined;
      const hasUnclosedRevivedAlerts =
        isCurrentlyClosed && activeRevivedIds.length > 0 && activeReplayAlerts.length > 0;
      const reopenFalseRecovery =
        hasUnclosedRevivedAlerts ||
        hasIncompletePriorReopen ||
        (isCurrentlyClosed &&
          activeReplayAlerts.length > 0 &&
          (hadRejectedRecForEpisode || reclassifiedFalseRecFps.has(fp)) &&
          (effectiveRecFloor === 0 ||
            nextMaxFiring > effectiveRecFloor ||
            maxAlertEventId > maxGenuineRecId)) ||
        (isCurrentlyClosed &&
          nextMaxFiring > 0 &&
          (((effectiveRecFloor > 0 || hadRejectedRecForEpisode) && nextMaxFiring > effectiveRecFloor) ||
            (reclassifiedFalseRecFps.has(fp) &&
              (nextMaxFiring > effectiveRecFloor ||
                (nextMaxFiring === effectiveRecFloor && maxAlertEventId > maxGenuineRecId)))));

      // R40 P1-05 & R41 P1-04: If `fp` was ALREADY retired (`isCurrentlyClosed && !reopenFalseRecovery`), still collapse
      // any stranded open unrecovered alert card AND enqueue a remote Feishu compensating patch if already attached!
      if (
        isCurrentlyClosed &&
        !reopenFalseRecovery &&
        existingCardRow &&
        String(existingCardRow.state) === 'open' &&
        rawCardDetail?.alert_recovered !== true
      ) {
        const recTs = Number(row.recovered_at ?? effectiveRecFloor ?? 1) || 1;
        this.cancelPendingDecisions(`soc:${fp}`, '告警已自动恢复');
        const updClosed = this.updateCardState(
          `soc:${fp}`,
          'collapsed',
          {
            alert_recovered: true,
            collapse_reason: '告警已自动恢复',
            recovered_at: recTs,
          },
          recTs,
        );
        if (updClosed.updated && updClosed.card?.feishu_msg_id) {
          this.enqueueStartupCompensatingPatchInTx(updClosed.card.feishu_msg_id, updClosed.card, recTs);
        }
      }

      // R34 P0-3, R35 P0-2/P1-1, R36 P1-2/P1-4, R37 P0-5, R38 P1-5, R39 P0-10/P1-06, R40 P0-07/P1-07 & R41 P0-08/P1-02:
      let repairedPayloadJson: string | null = null;
      let repairedPayloadObj: Record<string, unknown> | null = null;
      let inferredFloorId = storedFloorId;
      const recCountForClamp = closedEpisodeCountByFp.get(fp) ?? (effectiveRecFloor > 0 ? 1 : 0);
      if (inferredFloorId > 0 && activeRevivedIds.length > 0) {
        inferredFloorId = Math.min(inferredFloorId, ...activeRevivedIds);
      }
      // R40 P0-07 & R41 P1-02: `closedEpisodeCountByFp` counts ONLY actual active->closed episode transitions
      // (duplicate recoveries at `@200` and `@201` NEVER inflate `recCountForClamp`!). Lower `inferredFloorId`
      // ONLY when ZERO post-recovery cooldown generations exist (`repairedCurrentEpisodeGen <= recCountForClamp + 1`).
      if (
        inferredFloorId > 0 &&
        repairedCurrentEpisodeGen <= recCountForClamp + 1 &&
        activeReplayAlerts.length > 0
      ) {
        inferredFloorId = Math.min(inferredFloorId, activeReplayAlerts[0]!.id);
      }

      // R37 P0-5, R39 P1-06, R40 P1-07 & R41 P0-08:
      // - `minCurrentEpCount = hits + 1 + activeRevivedIds.length` is a HARD lower bound on how many tail events
      //   (in ingestion order `id ASC`) belong to the current episode, so `310->900` inside a 2-hit Gen 3 (`hits = 1`)
      //   can NEVER be chosen as a generation split (`41-P0-08`)!
      // - Among legal split indices `1 <= i <= postFloorAlertRows.length - minCurrentEpCount`, choose the
      //   `priorPostRecCooldownGens` largest inter-event time gaps so `R37 P0-5` (`100 -> 500+560` claimed after
      //   `group_wait` with `hits = 0`) keeps `[500, 560]` while `40-P1-07` (`300+320 -> 500`) keeps `[500]`!
      const priorPostRecCooldownGens =
        storedFloorId === 0
          ? Math.max(0, repairedCurrentEpisodeGen - (recCountForClamp + 1))
          : 0;
      if (priorPostRecCooldownGens > 0 && postFloorAlertRows.length > priorPostRecCooldownGens) {
        const minCurrentEpCount = Math.max(1, Number(row.hits ?? 0) + 1 + activeRevivedIds.length);
        let maxSplitIdx = Math.max(
          priorPostRecCooldownGens,
          postFloorAlertRows.length - minCurrentEpCount,
        );
        // R42 P0-07: `startFingerprintEpisode` resets `fingerprints.payload` on every new generation, so when
        // `payloadObj` already holds a peak (`is_p0 === true` or `rate_per_min`) without false-recovery contamination,
        // never choose a `maxSplitIdx` that strips away the current episode's persisted peak (`310 -> 900` with `hits=0`)!
        if (!reopenFalseRecovery && activeRevivedIds.length === 0 && payloadObj) {
          const wantP0 = payloadObj.is_p0 === true;
          const wantRate =
            typeof payloadObj.rate_per_min === 'number' && Number.isFinite(payloadObj.rate_per_min)
              ? payloadObj.rate_per_min
              : null;
          const sliceCoversPeak = (startIdx: number): boolean => {
            const tail = postFloorAlertRows.slice(startIdx);
            if (tail.length === 0) return false;
            let anyP0 = false;
            let maxRate = -Infinity;
            for (const r of tail) {
              const o = safeJsonParse<Record<string, unknown> | null>(r.payload, null);
              if (o?.is_p0 === true) anyP0 = true;
              if (typeof o?.rate_per_min === 'number' && Number.isFinite(o.rate_per_min) && o.rate_per_min > maxRate) {
                maxRate = o.rate_per_min;
              }
            }
            if (wantP0 && !anyP0) return false;
            if (wantRate !== null && maxRate < wantRate) return false;
            return true;
          };
          if ((wantP0 || wantRate !== null) && sliceCoversPeak(priorPostRecCooldownGens)) {
            while (maxSplitIdx > priorPostRecCooldownGens && !sliceCoversPeak(maxSplitIdx)) {
              maxSplitIdx--;
            }
          }
        }
        const gapsBetween: Array<{ nextIdx: number; delta: number }> = [];
        for (let i = 1; i <= maxSplitIdx && i < postFloorAlertRows.length; i++) {
          const prevT = Number(postFloorAlertRows[i - 1]!.received_at ?? 0) || 0;
          const curT = Number(postFloorAlertRows[i]!.received_at ?? 0) || 0;
          gapsBetween.push({ nextIdx: i, delta: Math.max(0, curT - prevT) });
        }
        if (gapsBetween.length > 0) {
          gapsBetween.sort((a, b) => b.delta - a.delta || b.nextIdx - a.nextIdx);
          const chosenSplits = gapsBetween
            .slice(0, priorPostRecCooldownGens)
            .map((g) => g.nextIdx);
          const lastGenStartIdx = Math.max(...chosenSplits);
          const currentGenRows = postFloorAlertRows.slice(lastGenStartIdx);
          if (currentGenRows.length > 0) {
            inferredFloorId = Math.min(...currentGenRows.map((r) => Number(r.id ?? 0) || 0));
          }
        }
      }

      const shouldStayActive =
        row.recovered_at === null || row.recovered_at === undefined || reopenFalseRecovery;
      if (shouldStayActive && alertEvRows.length > 0) {
        let hadPreFloorAlertEvent =
          staleReclassifiedFps.has(fp) || Boolean(staleEvExistsStmt.get(fp));
        const candidateRows: Array<{ id: number; obj: Record<string, unknown> }> = [];
        for (const evRow of alertEvRows) {
          const evId = Number(evRow.id ?? 0) || 0;
          if (inferredFloorId > 0 && evId < inferredFloorId) {
            hadPreFloorAlertEvent = true;
            continue;
          }
          const evTs = Number(evRow.received_at ?? 0) || 0;
          if (effectiveRecFloor > 0 && evTs > 0 && evTs < effectiveRecFloor) {
            hadPreFloorAlertEvent = true;
            continue;
          }
          const evObj = safeJsonParse<Record<string, unknown> | null>(evRow.payload, null);
          if (evObj && typeof evObj === 'object' && typeof evObj.rule_id === 'string') {
            candidateRows.push({ id: evId, obj: evObj });
          }
        }

        const shouldFullReconstruct =
          prevMaxFiringCol === 0 ||
          reopenFalseRecovery ||
          storedFloorId > 0 ||
          activeRevivedIds.length > 0;

        if (shouldFullReconstruct && candidateRows.length > 0) {
          let best = { ...candidateRows[0]!.obj };
          for (let idx = 1; idx < candidateRows.length; idx++) {
            const cand = candidateRows[idx]!.obj;
            const bestAt = typeof best.received_at === 'number' ? best.received_at : 0;
            const candAt = typeof cand.received_at === 'number' ? cand.received_at : 0;
            const nextBase = candAt >= bestAt ? { ...best, ...cand } : { ...cand, ...best };
            if (typeof best.is_p0 === 'boolean' || typeof cand.is_p0 === 'boolean') {
              nextBase.is_p0 = Boolean(best.is_p0 || cand.is_p0);
            }
            if ('rate_per_min' in best || 'rate_per_min' in cand) {
              const rA = typeof best.rate_per_min === 'number' ? best.rate_per_min : null;
              const rB = typeof cand.rate_per_min === 'number' ? cand.rate_per_min : null;
              nextBase.rate_per_min = rA !== null && rB !== null ? Math.max(rA, rB) : (rA ?? rB);
            }
            best = nextBase;
          }
          const candidateJson = JSON.stringify(best);
          if (candidateJson !== row.payload || reopenFalseRecovery) {
            repairedPayloadJson = candidateJson;
            repairedPayloadObj = best;
          }
        } else if (
          // R36 P1-2, R38 P1-5 & R39 P1-06: Clamp `payloadObj` DOWN to the current generation's ceiling!
          ((effectiveRecFloor > 0 && hadPreFloorAlertEvent) || priorPostRecCooldownGens > 0) &&
          payloadObj &&
          candidateRows.length > 0
        ) {
          let ceilingIsP0 = false;
          let ceilingRate: number | null = null;
          for (const cr of candidateRows) {
            if (cr.obj.is_p0 === true) ceilingIsP0 = true;
            if (typeof cr.obj.rate_per_min === 'number') {
              ceilingRate =
                ceilingRate !== null ? Math.max(ceilingRate, cr.obj.rate_per_min) : cr.obj.rate_per_min;
            }
          }
          const clamped = { ...payloadObj };
          if (typeof clamped.is_p0 === 'boolean') {
            clamped.is_p0 = Boolean(clamped.is_p0 && ceilingIsP0);
          }
          if (typeof clamped.rate_per_min === 'number' && ceilingRate !== null) {
            clamped.rate_per_min = Math.min(clamped.rate_per_min, ceilingRate);
          }
          const clampedJson = JSON.stringify(clamped);
          if (clampedJson !== row.payload) {
            repairedPayloadJson = clampedJson;
            repairedPayloadObj = clamped;
          }
        }
      }

      if (reopenFalseRecovery) {
        const dueAnchor = Number(row.last_seen ?? row.first_seen ?? 1) || 1;
        const nextReopenedGen = Math.max(1, repairedCurrentEpisodeGen) + 1;
        reopenFpStmt.run(
          repairedPayloadJson,
          nextReopenedGen,
          dueAnchor,
          nextMaxFiring,
          nextMaxRecovered,
          inferredFloorId,
          inferredFloorId,
          fp,
        );
        if (hasOpenFalseRecoveryCard) {
          collapseFalseRecCardStmt.run(`soc:${fp}`);
        }
        for (const jRow of jobRows) {
          if (String(jRow.state) !== 'queued') continue;
          const resObj = safeJsonParse<Record<string, unknown> | null>(jRow.result, null);
          const pw = resObj?.pending_work as Record<string, unknown> | undefined;
          const pwAlert = pw?.alert as Record<string, unknown> | undefined;
          const pwAt =
            pwAlert && typeof pwAlert.received_at === 'number' && Number.isFinite(pwAlert.received_at)
              ? pwAlert.received_at
              : 0;
          if (pw?.kind === 's2_soc_recovered' && pwAt <= nextMaxFiring) {
            cancelStaleRecJobStmt.run(String(jRow.id));
          } else if (pw?.kind === 's2_soc') {
            updateQueuedJobResultStmt.run(
              JSON.stringify({
                ...resObj,
                pending_work: {
                  ...pw,
                  episodeGen: nextReopenedGen,
                  ...(repairedPayloadObj ? { alert: repairedPayloadObj } : {}),
                },
              }),
              String(jRow.id),
            );
          }
        }
      } else if (repairedPayloadJson !== null) {
        updateFpWithPayloadStmt.run(
          repairedPayloadJson,
          nextMaxFiring,
          nextMaxRecovered,
          inferredFloorId,
          inferredFloorId,
          fp,
        );
        if (repairedPayloadObj) {
          for (const jRow of jobRows) {
            if (String(jRow.state) !== 'queued') continue;
            const resObj = safeJsonParse<Record<string, unknown> | null>(jRow.result, null);
            const pw = resObj?.pending_work as Record<string, unknown> | undefined;
            if (pw && pw.kind === 's2_soc') {
              updateQueuedJobResultStmt.run(
                JSON.stringify({
                  ...resObj,
                  pending_work: { ...pw, alert: repairedPayloadObj },
                }),
                String(jRow.id),
              );
            }
          }
        }
      } else if (
        nextMaxFiring > prevMaxFiringCol ||
        nextMaxRecovered !== prevMaxRecCol ||
        reclassifiedFalseRecFps.has(fp) ||
        hadRejectedRecEv ||
        inferredFloorId !== storedFloorId
      ) {
        updateFpStmt.run(
          nextMaxFiring,
          nextMaxRecovered,
          inferredFloorId,
          inferredFloorId,
          fp,
        );
      }
    }
  }

  private releaseCancelledNeverExecutedIdemKeysInTx(): number {
    const rows = this.db
      .prepare(
        `SELECT id, idem_key, receipt FROM ledger
         WHERE claim_status = 'cancelled'
           AND executed_at IS NULL
           AND idem_key NOT LIKE '%:cancelled:%'`,
      )
      .all() as Array<{ id: string; idem_key: string; receipt: unknown }>;
    if (rows.length === 0) return 0;
    const stmt = this.db.prepare(
      `UPDATE ledger SET idem_key = ?, receipt = ? WHERE id = ? AND claim_status = 'cancelled' AND executed_at IS NULL`,
    );
    let released = 0;
    for (const r of rows) {
      const existingReceipt = safeJsonParse<Record<string, unknown>>(r.receipt, {});
      const originalIdemKey =
        typeof existingReceipt.original_idem_key === 'string'
          ? existingReceipt.original_idem_key
          : r.idem_key;
      const releasedKey = `${r.idem_key}:cancelled:${r.id}`;
      const res = stmt.run(
        releasedKey,
        JSON.stringify({ ...existingReceipt, original_idem_key: originalIdemKey }),
        r.id,
      );
      released += Number(res.changes);
    }
    return released;
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as SqlRow[];
    const exists = cols.some((c) => c.name === column);
    if (!exists) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  raw(): DatabaseSync {
    return this.db;
  }

  path(): string {
    return this.dbPath;
  }

  close(): void {
    this.db.close();
  }

  listTables(): string[] {
    const rows = this.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as SqlRow[];
    return rows.map((r) => String(r.name));
  }

  /**
   * Re-entrant transaction wrapper (P2-01):
   * Increments `txDepth` ONLY AFTER `BEGIN IMMEDIATE` / `SAVEPOINT` succeeds so a failed
   * acquisition never leaves `txDepth` stuck > 0 on the connection.
   */
  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      const sp = `sp_${this.txDepth}`;
      this.db.exec(`SAVEPOINT ${sp}`);
      this.txDepth += 1;
      try {
        const result = fn();
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (err) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
        } catch {
          // Ignore rollback failure when transaction is already aborted.
        }
        throw err;
      } finally {
        this.txDepth -= 1;
      }
    }

    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure when transaction is already aborted.
      }
      throw err;
    } finally {
      this.txDepth = 0;
    }
  }

  // ==================== cursors ====================

  getCursor(source: string): string | null {
    const row = this.db.prepare('SELECT cursor FROM cursors WHERE source = ?').get(source) as
      | SqlRow
      | undefined;
    if (!row || row.cursor === null || row.cursor === undefined) return null;
    return String(row.cursor);
  }

  setCursor(source: string, cursor: string, updatedAt: number = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO cursors (source, cursor, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(source) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`,
      )
      .run(source, cursor, updatedAt);
  }

  // ==================== events ====================

  insertEvent(ev: Omit<EventRecord, 'id'>): { inserted: boolean; id?: number } {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO events
         (source, ext_id, chat_id, sender_id, kind, fp, score, channel, payload, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ev.source,
        ev.ext_id,
        ev.chat_id,
        ev.sender_id,
        ev.kind,
        ev.fp,
        ev.score,
        ev.channel,
        JSON.stringify(ev.payload ?? {}),
        ev.received_at,
      );
    const changes = Number(res.changes);
    if (changes === 0) return { inserted: false };
    return { inserted: true, id: Number(res.lastInsertRowid) };
  }

  getEventByExtId(extId: string): EventRecord | null {
    const row = this.db.prepare('SELECT * FROM events WHERE ext_id = ?').get(extId) as
      | SqlRow
      | undefined;
    return row ? this.mapEvent(row) : null;
  }

  /**
   * R39 P1-17: Resolves the creation timestamp of a card's anchor message across BOTH regular `events`
   * (`ext_id = anchorMsgId`) AND clarification continuation events (`ext_id = 'wait_reply:<jobId>:<anchorMsgId>'`).
   */
  findAnchorMessageTimestamp(
    chatId: string,
    anchorMsgId: string,
    jobId?: string | null,
  ): number {
    const extractEvTs = (ev: EventRecord | null): number => {
      if (!ev) return 0;
      const p = ev.payload as Record<string, unknown> | null;
      if (typeof p?.msg_create_time === 'number' && p.msg_create_time > 0) {
        return p.msg_create_time;
      }
      if (typeof p?.create_time === 'number' && p.create_time > 0) {
        return p.create_time;
      }
      // R40 P1-18: Legacy `wait_reply` events recorded ingestion wall-clock `ev.received_at` without
      // `msg_create_time` -> return `0` rather than misclassifying a real Feishu child reply as older!
      if (ev.kind === 'wait_reply') {
        return 0;
      }
      if (typeof p?.received_at === 'number' && p.received_at > 0) {
        return p.received_at;
      }
      return ev.received_at > 0 ? ev.received_at : 0;
    };

    const direct = extractEvTs(this.getEventByExtId(anchorMsgId));
    if (direct > 0) return direct;

    if (jobId) {
      const byJob = extractEvTs(this.getEventByExtId(`wait_reply:${jobId}:${anchorMsgId}`));
      if (byJob > 0) return byJob;
    }

    const waitRow = this.db
      .prepare(
        `SELECT * FROM events
         WHERE source = 'feishu' AND kind = 'wait_reply' AND chat_id = ? AND ext_id LIKE ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(chatId, `wait_reply:%:${anchorMsgId}`) as SqlRow | undefined;
    return waitRow ? extractEvTs(this.mapEvent(waitRow)) : 0;
  }

  listEvents(opts?: { source?: string; fp?: string; since?: number; limit?: number }): EventRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (opts?.source) {
      clauses.push('source = ?');
      params.push(opts.source);
    }
    if (opts?.fp) {
      clauses.push('fp = ?');
      params.push(opts.fp);
    }
    if (opts?.since !== undefined) {
      clauses.push('received_at >= ?');
      params.push(opts.since);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = opts?.limit ?? 100;
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM events ${where} ORDER BY received_at DESC, id DESC LIMIT ?`)
      .all(...params) as SqlRow[];
    return rows.map((r) => this.mapEvent(r));
  }

  private mapEvent(row: SqlRow): EventRecord {
    return {
      id: Number(row.id),
      source: String(row.source),
      ext_id: String(row.ext_id),
      chat_id: String(row.chat_id ?? ''),
      sender_id: String(row.sender_id ?? ''),
      kind: String(row.kind ?? ''),
      fp: row.fp === null || row.fp === undefined ? null : String(row.fp),
      score: Number(row.score ?? 0),
      channel: String(row.channel ?? 'silent') as CardChannel,
      payload: safeJsonParse<Record<string, unknown>>(row.payload, {}),
      received_at: Number(row.received_at ?? 0),
    };
  }

  // ==================== fingerprints, episode_gen & fix_attempts ====================

  private mergeFiringPayload(
    existing: ExtendedFingerprintRecord | null | undefined,
    incomingPayload: Record<string, unknown> | null | undefined,
  ): { payloadJson: string | null; nextMaxFiring: number } {
    const existingPayload = existing?.payload;
    // R33 P0-2: Use `||` (never `??`) so pre-R32 `max_firing_at = 0` always falls back to `payload.received_at`!
    const prevMaxFiring =
      Number(existing?.max_firing_at || 0) || Number(existingPayload?.received_at || 0) || 0;
    const incomingAt =
      incomingPayload && typeof incomingPayload.received_at === 'number'
        ? incomingPayload.received_at
        : 0;
    const nextMaxFiring = Math.max(prevMaxFiring, incomingAt);
    if (!incomingPayload && !existingPayload) {
      return { payloadJson: null, nextMaxFiring };
    }
    // R32 P0-4 & R33 P0-3: Never allow an out-of-order OLDER firing (`incomingAt < prevMaxFiring`) to overwrite
    // the active episode's `received_at` or peak P0 / rate_per_min, while keeping `payload` free of synthetic keys!
    const merged: Record<string, unknown> =
      incomingAt > 0 && prevMaxFiring > incomingAt && existingPayload
        ? { ...incomingPayload, ...existingPayload }
        : { ...(existingPayload ?? {}), ...(incomingPayload ?? {}) };
    if (
      existing &&
      existing.recovered_at === null &&
      existingPayload &&
      incomingPayload &&
      (typeof existingPayload.is_p0 === 'boolean' || typeof incomingPayload.is_p0 === 'boolean')
    ) {
      merged.is_p0 = Boolean(existingPayload.is_p0 || incomingPayload.is_p0);
      if ('rate_per_min' in existingPayload || 'rate_per_min' in incomingPayload) {
        const rA = typeof existingPayload.rate_per_min === 'number' ? existingPayload.rate_per_min : null;
        const rB = typeof incomingPayload.rate_per_min === 'number' ? incomingPayload.rate_per_min : null;
        merged.rate_per_min = rA !== null && rB !== null ? Math.max(rA, rB) : (rA ?? rB);
      }
    }
    return { payloadJson: JSON.stringify(merged), nextMaxFiring };
  }

  ensureFingerprint(
    fp: string,
    scenario: string,
    groupUntil: number | null,
    now: number = Date.now(),
    payload?: Record<string, unknown> | null,
  ): ExtendedFingerprintRecord {
    const existing = this.getFingerprint(fp);
    const merged =
      payload !== undefined && payload !== null
        ? this.mergeFiringPayload(existing, payload)
        : { payloadJson: null, nextMaxFiring: existing?.max_firing_at ?? 0 };
    this.db
      .prepare(
        `INSERT OR IGNORE INTO fingerprints
         (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, base_sha, red_locks, max_firing_at)
         VALUES (?, ?, ?, NULL, NULL, 0, ?, ?, ?, NULL, 1, 0, NULL, NULL, ?)`,
      )
      .run(fp, scenario, groupUntil, now, now, merged.payloadJson, merged.nextMaxFiring);
    if (merged.payloadJson !== null) {
      this.db
        .prepare(
          'UPDATE fingerprints SET payload = ?, last_seen = ?, max_firing_at = MAX(COALESCE(max_firing_at, 0), ?) WHERE fp = ?',
        )
        .run(merged.payloadJson, now, merged.nextMaxFiring, fp);
    }
    return this.getFingerprint(fp)!;
  }

  /**
   * Starts a brand-new alert episode for `fp` (first occurrence, after recovery, or after cooldown expires).
   * Increments `episode_gen` (P0-06) and resets `fix_attempts`, `base_sha`, `red_locks` for the new episode.
   */
  startFingerprintEpisode(
    fp: string,
    scenario: string,
    groupUntil: number | null,
    now: number = Date.now(),
    payload?: Record<string, unknown> | null,
  ): ExtendedFingerprintRecord {
    return this.transaction(() => {
      const existing = this.getFingerprint(fp);
      const prevMaxFiring =
        Number(existing?.max_firing_at || 0) || Number(existing?.payload?.received_at || 0) || 0;
      const incomingAt =
        payload && typeof payload.received_at === 'number' ? payload.received_at : 0;
      const nextMaxFiring = Math.max(prevMaxFiring, incomingAt);
      const payloadJson =
        payload !== undefined && payload !== null
          ? JSON.stringify(payload)
          : existing?.payload
            ? JSON.stringify(existing.payload)
            : null;
      // R36 P1-4: Record exact `episode_event_floor_id` for the new episode so DB reopen backfill
      // NEVER imports prior-generation peak severity (`rate_per_min` / `is_p0`) across cooldown expiry!
      let eventFloorId = 0;
      const incomingExtId =
        payload && typeof payload.message_id === 'string' && payload.message_id.trim()
          ? payload.message_id.trim()
          : '';
      if (incomingExtId) {
        const extRow = this.db
          .prepare('SELECT id FROM events WHERE ext_id = ? LIMIT 1')
          .get(incomingExtId) as SqlRow | undefined;
        if (extRow && Number(extRow.id) > 0) {
          eventFloorId = Number(extRow.id);
        }
      }
      if (eventFloorId === 0) {
        const maxRow = this.db
          .prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM events')
          .get() as SqlRow | undefined;
        const maxAllId = Number(maxRow?.max_id ?? 0) || 0;
        if (payload && incomingAt > 0) {
          const latestFpRow = this.db
            .prepare(
              `SELECT id, received_at, payload FROM events
               WHERE source = 'soc' AND kind = 'soc_alert' AND fp = ?
               ORDER BY id DESC LIMIT 1`,
            )
            .get(fp) as SqlRow | undefined;
          if (
            latestFpRow &&
            Number(latestFpRow.received_at) === incomingAt &&
            String(latestFpRow.payload ?? '') === payloadJson
          ) {
            eventFloorId = Number(latestFpRow.id) || maxAllId + 1;
          } else {
            eventFloorId = maxAllId + 1;
          }
        } else {
          eventFloorId = maxAllId + 1;
        }
      }
      this.db
        .prepare(
          `INSERT INTO fingerprints
           (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, base_sha, red_locks, max_firing_at, episode_event_floor_id)
           VALUES (?, ?, ?, NULL, NULL, 0, ?, ?, ?, NULL, 1, 0, NULL, NULL, ?, ?)
           ON CONFLICT(fp) DO UPDATE SET
             scenario = excluded.scenario,
             group_until = excluded.group_until,
             cooldown_until = NULL,
             hits = 0,
             last_seen = excluded.last_seen,
             payload = COALESCE(excluded.payload, fingerprints.payload),
             recovered_at = NULL,
             episode_gen = COALESCE(fingerprints.episode_gen, 0) + 1,
             fix_attempts = 0,
             base_sha = NULL,
             red_locks = NULL,
             max_firing_at = MAX(COALESCE(fingerprints.max_firing_at, 0), excluded.max_firing_at),
             episode_event_floor_id = excluded.episode_event_floor_id
           WHERE fingerprints.inflight_job IS NULL`,
        )
        .run(fp, scenario, groupUntil, now, now, payloadJson, nextMaxFiring, eventFloorId);
      return this.getFingerprint(fp)!;
    });
  }

  getFingerprint(fp: string): ExtendedFingerprintRecord | null {
    const row = this.db.prepare('SELECT * FROM fingerprints WHERE fp = ?').get(fp) as
      | SqlRow
      | undefined;
    return row ? this.mapFingerprint(row) : null;
  }

  incrementFingerprintHits(
    fp: string,
    now: number = Date.now(),
    payload?: Record<string, unknown> | null,
  ): ExtendedFingerprintRecord | null {
    const existing = this.getFingerprint(fp);
    if (payload !== undefined && payload !== null) {
      const merged = this.mergeFiringPayload(existing, payload);
      this.db
        .prepare(
          'UPDATE fingerprints SET hits = hits + 1, last_seen = ?, payload = ?, max_firing_at = MAX(COALESCE(max_firing_at, 0), ?) WHERE fp = ?',
        )
        .run(now, merged.payloadJson, merged.nextMaxFiring, fp);
    } else {
      this.db
        .prepare('UPDATE fingerprints SET hits = hits + 1, last_seen = ? WHERE fp = ?')
        .run(now, fp);
    }
    return this.getFingerprint(fp);
  }

  claimFingerprint(
    fp: string,
    jobId: string,
    now: number = Date.now(),
    scenario: string = 's2_soc',
    payload?: Record<string, unknown> | null,
    expectedGen?: number,
  ): { claimed: boolean; record: ExtendedFingerprintRecord } {
    const expectedGenParam =
      expectedGen !== undefined && Number.isFinite(expectedGen) ? expectedGen : null;
    return this.transaction(() => {
      const before = this.getFingerprint(fp);
      const mergedBefore =
        payload !== undefined && payload !== null
          ? this.mergeFiringPayload(before, payload)
          : { payloadJson: null, nextMaxFiring: before?.max_firing_at ?? 0 };
      if (expectedGenParam === null) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO fingerprints
             (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, base_sha, red_locks, max_firing_at)
             VALUES (?, ?, NULL, NULL, NULL, 0, ?, ?, ?, NULL, 1, 0, NULL, NULL, ?)`,
          )
          .run(fp, scenario, now, now, mergedBefore.payloadJson, mergedBefore.nextMaxFiring);
      }

      const res = this.db
        .prepare(
          `UPDATE fingerprints
           SET inflight_job = ?
           WHERE fp = ?
             AND inflight_job IS NULL
             AND recovered_at IS NULL
             AND (cooldown_until IS NULL OR cooldown_until < ?)
             AND (? IS NULL OR episode_gen = ?)`,
        )
        .run(jobId, fp, now, expectedGenParam, expectedGenParam);

      const claimed = Number(res.changes) === 1;
      if (!claimed) {
        // Only increment hits when the fingerprint is actively live (not recovered & not mismatched generation)
        const existing = this.getFingerprint(fp);
        if (existing && existing.recovered_at === null && (expectedGenParam === null || existing.episode_gen === expectedGenParam)) {
          const merged =
            payload !== undefined && payload !== null
              ? this.mergeFiringPayload(existing, payload)
              : null;
          if (merged !== null && merged.payloadJson !== null) {
            this.db
              .prepare(
                'UPDATE fingerprints SET hits = hits + 1, last_seen = ?, payload = ?, max_firing_at = MAX(COALESCE(max_firing_at, 0), ?) WHERE fp = ?',
              )
              .run(now, merged.payloadJson, merged.nextMaxFiring, fp);
          } else {
            this.db
              .prepare('UPDATE fingerprints SET hits = hits + 1, last_seen = ? WHERE fp = ?')
              .run(now, fp);
          }
        }
      } else {
        const current = this.getFingerprint(fp);
        const merged =
          payload !== undefined && payload !== null
            ? this.mergeFiringPayload(current, payload)
            : null;
        if (merged !== null && merged.payloadJson !== null) {
          this.db
            .prepare(
              'UPDATE fingerprints SET last_seen = ?, group_until = NULL, payload = ?, max_firing_at = MAX(COALESCE(max_firing_at, 0), ?) WHERE fp = ?',
            )
            .run(now, merged.payloadJson, merged.nextMaxFiring, fp);
        } else {
          this.db
            .prepare('UPDATE fingerprints SET last_seen = ?, group_until = NULL WHERE fp = ?')
            .run(now, fp);
        }
      }
      const record = this.getFingerprint(fp) ?? {
        fp,
        scenario,
        group_until: null,
        inflight_job: null,
        cooldown_until: null,
        hits: 0,
        first_seen: now,
        last_seen: now,
        payload: payload ?? null,
        recovered_at: null,
        episode_gen: 0,
        fix_attempts: 0,
        base_sha: null,
        red_locks: null,
      };
      return { claimed, record };
    });
  }

  /**
   * P0-06: Verifies BOTH owning `inflight_job === jobId` AND `episode_gen === expectedGen`
   * AND that the episode has not been recovered.
   */
  verifyFingerprintOwner(fp: string, jobId: string, expectedGen?: number): boolean {
    const row = this.getFingerprint(fp);
    if (!row) return false;
    if (row.inflight_job !== jobId) return false;
    if (row.recovered_at !== null) return false;
    if (expectedGen !== undefined && row.episode_gen !== expectedGen) return false;
    return true;
  }

  private resolveEpisodeStorageKey(episodeKey: string): { storageKey: string; linkedFp?: string } {
    const genMatch = episodeKey.match(/^soc:(.+):g(\d+)$/);
    if (genMatch?.[1] && genMatch[2]) {
      const baseFp = genMatch[1];
      const gen = Number(genMatch[2]);
      const rec = this.getFingerprint(baseFp);
      if (rec && rec.episode_gen === gen) {
        return { storageKey: baseFp, linkedFp: baseFp };
      }
      return { storageKey: episodeKey };
    }
    if (episodeKey.startsWith('soc:')) {
      const baseFp = episodeKey.slice(4);
      if (this.getFingerprint(baseFp)) {
        return { storageKey: baseFp, linkedFp: baseFp };
      }
    }
    return { storageKey: episodeKey };
  }

  /**
   * P0-05: Atomically consumes one green repair attempt against the durable episode counter (`maxAttempts <= 2`).
   * Survives crash & orphan recovery so an episode that already launched 2 green attempts can NEVER launch more!
   */
  consumeFixAttempt(
    episodeKey: string,
    maxAttempts: number = 2,
    now: number = Date.now(),
  ): { allowed: boolean; attempts: number; maxAttempts: number } {
    const cap = Math.min(2, Math.max(1, maxAttempts));
    const { storageKey: key } = this.resolveEpisodeStorageKey(episodeKey);

    return this.transaction(() => {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO fingerprints
           (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, base_sha, red_locks)
           VALUES (?, 'repair_episode', NULL, NULL, NULL, 0, ?, ?, NULL, NULL, 1, 0, NULL, NULL)`,
        )
        .run(key, now, now);

      const res = this.db
        .prepare(
          `UPDATE fingerprints
           SET fix_attempts = COALESCE(fix_attempts, 0) + 1, last_seen = ?
           WHERE fp = ? AND COALESCE(fix_attempts, 0) < ?`,
        )
        .run(now, key, cap);

      const rec = this.getFingerprint(key)!;
      return {
        allowed: Number(res.changes) === 1,
        attempts: rec.fix_attempts,
        maxAttempts: cap,
      };
    });
  }

  getFixAttempts(episodeKey: string): number {
    const { storageKey: key } = this.resolveEpisodeStorageKey(episodeKey);
    return this.getFingerprint(key)?.fix_attempts ?? 0;
  }

  saveEpisodeRedState(
    episodeKey: string,
    baseSha: string | null,
    redLocks: Record<string, unknown> | null,
    now: number = Date.now(),
  ): void {
    const { storageKey: key } = this.resolveEpisodeStorageKey(episodeKey);
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO fingerprints
           (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, base_sha, red_locks)
           VALUES (?, 'repair_episode', NULL, NULL, NULL, 0, ?, ?, NULL, NULL, 1, 0, ?, ?)`,
        )
        .run(key, now, now, baseSha, redLocks ? JSON.stringify(redLocks) : null);

      this.db
        .prepare('UPDATE fingerprints SET base_sha = ?, red_locks = ?, last_seen = ? WHERE fp = ?')
        .run(baseSha, redLocks ? JSON.stringify(redLocks) : null, now, key);
    });
  }

  /**
   * Releases a fingerprint's Single-Flight lock and starts cooldown.
   * When `expectedJobId` / `expectedGen` are supplied (P0-06), enforces BOTH in SQL.
   */
  releaseFingerprint(
    fp: string,
    cooldownMs: number,
    now: number = Date.now(),
    expectedJobId?: string,
    expectedGen?: number,
  ): boolean {
    const cooldownUntil = cooldownMs > 0 ? now + cooldownMs : null;
    if (expectedJobId !== undefined && expectedGen !== undefined) {
      const res = this.db
        .prepare(
          `UPDATE fingerprints
           SET inflight_job = NULL, cooldown_until = ?, last_seen = ?
           WHERE fp = ? AND inflight_job = ? AND episode_gen = ?`,
        )
        .run(cooldownUntil, now, fp, expectedJobId, expectedGen);
      return Number(res.changes) === 1;
    }
    if (expectedJobId !== undefined) {
      const res = this.db
        .prepare(
          `UPDATE fingerprints
           SET inflight_job = NULL, cooldown_until = ?, last_seen = ?
           WHERE fp = ? AND inflight_job = ?`,
        )
        .run(cooldownUntil, now, fp, expectedJobId);
      return Number(res.changes) === 1;
    }
    const res = this.db
      .prepare(
        `UPDATE fingerprints
         SET inflight_job = NULL, cooldown_until = ?, last_seen = ?
         WHERE fp = ?`,
      )
      .run(cooldownUntil, now, fp);
    return Number(res.changes) === 1;
  }

  clearFingerprintInflight(
    fp: string,
    now: number = Date.now(),
    expectedJobId?: string,
    expectedGen?: number,
  ): boolean {
    if (expectedJobId !== undefined && expectedGen !== undefined) {
      const res = this.db
        .prepare(
          'UPDATE fingerprints SET inflight_job = NULL, last_seen = ? WHERE fp = ? AND inflight_job = ? AND episode_gen = ?',
        )
        .run(now, fp, expectedJobId, expectedGen);
      return Number(res.changes) === 1;
    }
    if (expectedJobId !== undefined) {
      const res = this.db
        .prepare('UPDATE fingerprints SET inflight_job = NULL, last_seen = ? WHERE fp = ? AND inflight_job = ?')
        .run(now, fp, expectedJobId);
      return Number(res.changes) === 1;
    }
    const res = this.db
      .prepare('UPDATE fingerprints SET inflight_job = NULL, last_seen = ? WHERE fp = ?')
      .run(now, fp);
    return Number(res.changes) === 1;
  }

  /**
   * P0-06: On alert recovery, clear `inflight_job`, cancel pending `group_until = NULL`,
   * and stamp `recovered_at = now` so a pending `group_wait` NEVER fires after recovery!
   */
  markFingerprintRecovered(
    fp: string,
    now: number = Date.now(),
    expectedJobId?: string,
    recoveryReceivedAt?: number,
  ): boolean {
    const recAtParam = recoveryReceivedAt && recoveryReceivedAt > 0 ? recoveryReceivedAt : 0;
    if (expectedJobId !== undefined) {
      const res = this.db
        .prepare(
          `UPDATE fingerprints
           SET inflight_job = NULL, group_until = NULL, recovered_at = ?, last_seen = ?,
               max_recovered_at = MAX(COALESCE(max_recovered_at, 0), ?)
           WHERE fp = ? AND (inflight_job IS NULL OR inflight_job = ?)`,
        )
        .run(now, now, recAtParam, fp, expectedJobId);
      return Number(res.changes) === 1;
    }
    const res = this.db
      .prepare(
        `UPDATE fingerprints
         SET inflight_job = NULL, group_until = NULL, recovered_at = ?, last_seen = ?,
             max_recovered_at = MAX(COALESCE(max_recovered_at, 0), ?)
         WHERE fp = ?`,
      )
      .run(now, now, recAtParam, fp);
    if (Number(res.changes) === 1) {
      return true;
    }
    if (recAtParam > 0) {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO fingerprints
           (fp, scenario, group_until, inflight_job, cooldown_until, hits, first_seen, last_seen, payload, recovered_at, episode_gen, fix_attempts, base_sha, red_locks, max_recovered_at)
           VALUES (?, 's2_soc', NULL, NULL, NULL, 0, ?, ?, NULL, ?, 1, 0, NULL, NULL, ?)`,
        )
        .run(fp, now, now, now, recAtParam);
    }
    return false;
  }

  private scanMatchingActiveSocFingerprints(ruleId: string, service?: string): string[] {
    const normRule = ruleId.trim().toLowerCase();
    if (!normRule || normRule === 'unknown_rule') return [];
    const normSvc =
      service && service.trim() && service.trim().toLowerCase() !== 'unknown-service'
        ? service.trim().toLowerCase()
        : null;
    // R31 P0-4: NEVER treat a missing service (`unknown-service`) as a wildcard across active services!
    if (normSvc === null) return [];

    const matched = new Set<string>();
    const activeRows = this.db
      .prepare(
        `SELECT fp, payload FROM fingerprints
         WHERE recovered_at IS NULL AND (scenario = 's2_soc' OR inflight_job IS NOT NULL OR group_until IS NOT NULL)`,
      )
      .all() as SqlRow[];

    const payloadMatches = (rawPayload: unknown): boolean => {
      const obj =
        typeof rawPayload === 'string'
          ? safeJsonParse<Record<string, unknown> | null>(rawPayload, null)
          : (rawPayload as Record<string, unknown> | null);
      if (!obj || typeof obj !== 'object') return false;
      const r = typeof obj.rule_id === 'string' ? obj.rule_id.trim().toLowerCase() : '';
      if (r !== normRule) return false;
      const s = typeof obj.service === 'string' ? obj.service.trim().toLowerCase() : '';
      if (s !== normSvc) return false;
      return true;
    };

    const unpayloadedActiveFps: string[] = [];
    for (const row of activeRows) {
      const fp = String(row.fp);
      if (payloadMatches(row.payload)) {
        matched.add(fp);
      } else if (row.payload === null || row.payload === undefined) {
        unpayloadedActiveFps.push(fp);
      }
    }

    if (unpayloadedActiveFps.length > 0) {
      // R32 P0-6: Query per `fp` directly (`WHERE fp = ? ORDER BY id DESC LIMIT 1`) instead of a global `LIMIT 200`!
      const perFpStmt = this.db.prepare(
        `SELECT payload FROM events
         WHERE source = 'soc' AND kind = 'soc_alert' AND fp = ?
         ORDER BY id DESC LIMIT 1`,
      );
      for (const fp of unpayloadedActiveFps) {
        const ev = perFpStmt.get(fp) as SqlRow | undefined;
        if (ev && payloadMatches(ev.payload)) {
          matched.add(fp);
        }
      }
    }
    return [...matched];
  }

  countActiveSocFingerprintsByRuleAndService(ruleId: string, service?: string): number {
    return this.scanMatchingActiveSocFingerprints(ruleId, service).length;
  }

  private enqueueStartupCompensatingPatchInTx(
    feishuMsgId: string,
    card: Card,
    updatedAt: number,
  ): void {
    const mid = feishuMsgId.trim();
    if (!mid) return;
    const raw = this.getCursor('feishu:pending_comp_patches');
    const current = raw ? safeJsonParse<Record<string, Card>>(raw, {}) : {};
    current[mid] = card;
    this.setCursor('feishu:pending_comp_patches', JSON.stringify(current), updatedAt);
  }

  recordRuleServiceRecoveryWatermark(
    ruleId: string,
    service: string | undefined,
    recReceivedAt: number,
    updatedAt: number = Date.now(),
  ): boolean {
    const normRule = ruleId.trim().toLowerCase();
    const normSvc =
      service && service.trim() && service.trim().toLowerCase() !== 'unknown-service'
        ? service.trim().toLowerCase()
        : '';
    if (!normRule || normRule === 'unknown_rule' || !normSvc || !(recReceivedAt > 0)) return false;
    const key = `soc:rec_wm:${JSON.stringify([normRule, normSvc])}`;
    const prev = Number(this.getCursor(key) ?? '0') || 0;
    if (recReceivedAt > prev) {
      this.setCursor(key, String(recReceivedAt), updatedAt);
    }
    return true;
  }

  /**
   * R40 P0-05: Finds the maximum firing timestamp across BOTH `fingerprints` AND `events` (`kind = 'soc_alert'`)
   * for `(ruleId, service)` so legacy closed fingerprints with `payload = NULL` still block older watermarks!
   */
  getMaxFiringTimestampForRuleService(ruleId: string, service?: string): number {
    const normRule = ruleId.trim().toLowerCase();
    const normSvc =
      service && service.trim() && service.trim().toLowerCase() !== 'unknown-service'
        ? service.trim().toLowerCase()
        : '';
    if (!normRule || normRule === 'unknown_rule' || !normSvc) return 0;

    let maxTs = 0;
    const fpRows = this.db
      .prepare("SELECT fp, payload, max_firing_at FROM fingerprints WHERE scenario = 's2_soc'")
      .all() as SqlRow[];
    const unpayloadedFps = new Map<string, number>();
    for (const r of fpRows) {
      const fMax = Number(r.max_firing_at ?? 0) || 0;
      const p = safeJsonParse<Record<string, unknown> | null>(r.payload, null);
      if (p) {
        const pr = typeof p.rule_id === 'string' ? p.rule_id.trim().toLowerCase() : '';
        const ps = typeof p.service === 'string' ? p.service.trim().toLowerCase() : '';
        if (pr === normRule && ps === normSvc && fMax > maxTs) {
          maxTs = fMax;
        }
      } else if (fMax > maxTs) {
        unpayloadedFps.set(String(r.fp), fMax);
      }
    }

    const evRows = this.db
      .prepare("SELECT fp, payload, received_at FROM events WHERE source = 'soc' AND kind = 'soc_alert'")
      .all() as SqlRow[];
    for (const ev of evRows) {
      const p = safeJsonParse<Record<string, unknown> | null>(ev.payload, null);
      const pr = typeof p?.rule_id === 'string' ? p.rule_id.trim().toLowerCase() : '';
      const ps = typeof p?.service === 'string' ? p.service.trim().toLowerCase() : '';
      if (pr === normRule && ps === normSvc) {
        const evTs = Number(ev.received_at ?? p?.received_at ?? 0) || 0;
        if (evTs > maxTs) maxTs = evTs;
        const evFp = typeof ev.fp === 'string' ? ev.fp : '';
        const fpMax = unpayloadedFps.get(evFp) ?? 0;
        if (fpMax > maxTs) maxTs = fpMax;
      }
    }
    return maxTs;
  }

  getRuleServiceRecoveryWatermark(ruleId: string, service?: string): number {
    const normRule = ruleId.trim().toLowerCase();
    const normSvc =
      service && service.trim() && service.trim().toLowerCase() !== 'unknown-service'
        ? service.trim().toLowerCase()
        : '';
    if (!normRule || normRule === 'unknown_rule' || !normSvc) return 0;
    const tupleVal =
      Number(this.getCursor(`soc:rec_wm:${JSON.stringify([normRule, normSvc])}`) ?? '0') || 0;
    if (tupleVal > 0) return tupleVal;
    if (!normRule.includes(':') && !normSvc.includes(':')) {
      return Number(this.getCursor(`soc:rec_wm:${normRule}:${normSvc}`) ?? '0') || 0;
    }
    return 0;
  }

  /**
   * R30 P1-3 & R32 P0-6: Finds active (unrecovered) `s2_soc` fingerprints matching `(ruleId, service)`
   * when a SOC recovery card omits the `error` / stack field, querying `events` per-`fp` with NO global `LIMIT 200`!
   */
  findActiveSocFingerprintsByRuleAndService(ruleId: string, service?: string): string[] {
    const matched = this.scanMatchingActiveSocFingerprints(ruleId, service);
    // Fail closed if multiple distinct active error episodes exist simultaneously for the same (rule_id, service)
    if (matched.length > 1) {
      return [];
    }
    return matched;
  }

  /**
   * P0-06 & P0-05: On startup (ONLY AFTER exclusive runtime ownership is established!),
   * recover orphaned `inflight_job` claims while PRESERVING `episode_gen`, `fix_attempts`, `base_sha`, `red_locks`!
   */
  recoverOrphanedFingerprints(
    activeJobIds: ReadonlySet<string> = new Set(),
    now: number = Date.now(),
  ): string[] {
    return this.transaction(() => {
      const rows = this.db
        .prepare('SELECT * FROM fingerprints WHERE inflight_job IS NOT NULL')
        .all() as SqlRow[];
      const recovered: string[] = [];
      for (const row of rows) {
        const fp = String(row.fp);
        const ownerJob = String(row.inflight_job);
        if (activeJobIds.has(ownerJob)) continue;

        const hasPayload = typeof row.payload === 'string' && row.payload.trim().length > 0;
        const isRecovered = row.recovered_at !== null && row.recovered_at !== undefined;
        const nextGroupUntil = hasPayload && !isRecovered ? now : null;

        // Preserve fix_attempts, episode_gen, base_sha, red_locks across crash recovery!
        this.db
          .prepare(
            `UPDATE fingerprints
             SET inflight_job = NULL, group_until = ?, last_seen = ?
             WHERE fp = ? AND inflight_job = ?`,
          )
          .run(nextGroupUntil, now, fp, ownerJob);

        this.db
          .prepare(
            `UPDATE jobs SET state = 'cancelled', heartbeat_at = ?
             WHERE id = ? AND state IN ('queued', 'running')`,
          )
          .run(now, ownerJob);

        recovered.push(fp);
      }
      return recovered;
    });
  }

  listDueFingerprints(now: number = Date.now()): ExtendedFingerprintRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM fingerprints
         WHERE inflight_job IS NULL
           AND group_until IS NOT NULL
           AND group_until <= ?
           AND recovered_at IS NULL
           AND (cooldown_until IS NULL OR cooldown_until < ?)
         ORDER BY group_until ASC`,
      )
      .all(now, now) as SqlRow[];
    return rows.map((r) => this.mapFingerprint(r));
  }

  listFingerprints(): ExtendedFingerprintRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM fingerprints ORDER BY last_seen DESC')
      .all() as SqlRow[];
    return rows.map((r) => this.mapFingerprint(r));
  }

  private mapFingerprint(row: SqlRow): ExtendedFingerprintRecord {
    return {
      fp: String(row.fp),
      scenario: String(row.scenario ?? ''),
      group_until: row.group_until === null || row.group_until === undefined ? null : Number(row.group_until),
      inflight_job:
        row.inflight_job === null || row.inflight_job === undefined ? null : String(row.inflight_job),
      cooldown_until:
        row.cooldown_until === null || row.cooldown_until === undefined
          ? null
          : Number(row.cooldown_until),
      hits: Number(row.hits ?? 0),
      first_seen: Number(row.first_seen ?? 0),
      last_seen: Number(row.last_seen ?? 0),
      payload:
        row.payload === null || row.payload === undefined
          ? null
          : safeJsonParse<Record<string, unknown> | null>(row.payload, null),
      recovered_at:
        row.recovered_at === null || row.recovered_at === undefined ? null : Number(row.recovered_at),
      episode_gen: Number(row.episode_gen ?? 0),
      fix_attempts: Number(row.fix_attempts ?? 0),
      max_firing_at: Number(row.max_firing_at ?? 0),
      max_recovered_at: Number(row.max_recovered_at ?? 0),
      base_sha: row.base_sha === null || row.base_sha === undefined ? null : String(row.base_sha),
      red_locks:
        row.red_locks === null || row.red_locks === undefined
          ? null
          : safeJsonParse<Record<string, unknown> | null>(row.red_locks, null),
    };
  }

  // ==================== jobs ====================

  createJob(
    input: Omit<JobRecord, 'round' | 'result' | 'heartbeat_at' | 'created_at'> &
      Partial<Pick<JobRecord, 'round' | 'result' | 'heartbeat_at' | 'created_at'>>,
  ): JobRecord {
    const now = input.created_at ?? Date.now();
    const record: JobRecord = {
      id: input.id,
      scenario: input.scenario,
      fp: input.fp,
      thread_key: input.thread_key,
      service: input.service,
      worktree: input.worktree,
      state: input.state,
      round: input.round ?? 0,
      codex_thread: input.codex_thread,
      heartbeat_at: input.heartbeat_at ?? now,
      result: input.result ?? null,
      created_at: now,
    };
    this.db
      .prepare(
        `INSERT OR REPLACE INTO jobs
         (id, scenario, fp, thread_key, service, worktree, state, round, codex_thread, heartbeat_at, result, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.scenario,
        record.fp,
        record.thread_key,
        record.service,
        record.worktree,
        record.state,
        record.round,
        record.codex_thread,
        record.heartbeat_at,
        record.result === null ? null : JSON.stringify(record.result),
        record.created_at,
      );
    return record;
  }

  getJob(id: string): JobRecord | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? this.mapJob(row) : null;
  }

  getJobByThreadKey(threadKey: string): JobRecord | null {
    const row = this.db
      .prepare('SELECT * FROM jobs WHERE thread_key = ? ORDER BY created_at DESC LIMIT 1')
      .get(threadKey) as SqlRow | undefined;
    return row ? this.mapJob(row) : null;
  }

  updateJob(
    id: string,
    patch: Partial<
      Pick<JobRecord, 'state' | 'round' | 'codex_thread' | 'heartbeat_at' | 'result' | 'service' | 'worktree'>
    >,
  ): JobRecord | null {
    return this.transaction(() => {
      const existing = this.getJob(id);
      if (!existing) return null;
      // Preserve spec_session if caller passes a result patch without explicitly wiping it!
      let nextResult = patch.result !== undefined ? patch.result : existing.result;
      if (
        patch.result !== undefined &&
        patch.result !== null &&
        existing.result &&
        'spec_session' in existing.result &&
        !('spec_session' in patch.result)
      ) {
        nextResult = {
          spec_session: existing.result.spec_session,
          ...patch.result,
        };
      }
      const updated: JobRecord = {
        ...existing,
        ...patch,
        result: nextResult,
        heartbeat_at: patch.heartbeat_at ?? Date.now(),
      };
      this.db
        .prepare(
          `UPDATE jobs
           SET state = ?, round = ?, codex_thread = ?, heartbeat_at = ?, result = ?, service = ?, worktree = ?
           WHERE id = ?`,
        )
        .run(
          updated.state,
          updated.round,
          updated.codex_thread,
          updated.heartbeat_at,
          updated.result === null ? null : JSON.stringify(updated.result),
          updated.service,
          updated.worktree,
          id,
        );
      return updated;
    });
  }

  /**
   * P1-11: Atomically merges keys into `jobs.result` so review/step updates NEVER erase `spec_session`
   * or prior round records!
   */
  mergeJobResult(
    id: string,
    resultPatch: Record<string, unknown>,
    now: number = Date.now(),
  ): JobRecord | null {
    return this.transaction(() => {
      const existing = this.getJob(id);
      if (!existing) return null;
      const merged: Record<string, unknown> = {
        ...(existing.result ?? {}),
        ...resultPatch,
      };
      this.db
        .prepare('UPDATE jobs SET result = ?, heartbeat_at = ? WHERE id = ?')
        .run(JSON.stringify(merged), now, id);
      return this.getJob(id);
    });
  }

  listJobs(filter?: {
    state?: JobState | JobState[];
    scenario?: JobScenario | JobScenario[];
    limit?: number;
  }): JobRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.state) {
      const states = Array.isArray(filter.state) ? filter.state : [filter.state];
      if (states.length > 0) {
        clauses.push(`state IN (${states.map(() => '?').join(', ')})`);
        params.push(...states);
      }
    }
    if (filter?.scenario) {
      const scenarios = Array.isArray(filter.scenario) ? filter.scenario : [filter.scenario];
      if (scenarios.length > 0) {
        clauses.push(`scenario IN (${scenarios.map(() => '?').join(', ')})`);
        params.push(...scenarios);
      }
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = filter?.limit ?? 100;
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM jobs ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as SqlRow[];
    return rows.map((r) => this.mapJob(r));
  }

  /**
   * R3-14: Pages through ALL recoverable jobs in `states` ordered oldest-first (`rowid ASC`)
   * with NO bounded ceiling so older queued/running work is never stranded on startup!
   */
  listAllJobsByStates(states: JobState[], pageSize: number = 200): JobRecord[] {
    if (states.length === 0) return [];
    const placeholders = states.map(() => '?').join(', ');
    const results: JobRecord[] = [];
    let lastRowId = 0;
    const stmt = this.db.prepare(
      `SELECT rowid AS _rid, * FROM jobs
       WHERE state IN (${placeholders}) AND rowid > ?
       ORDER BY rowid ASC LIMIT ?`,
    );
    while (true) {
      const rows = stmt.all(...states, lastRowId, pageSize) as SqlRow[];
      if (rows.length === 0) break;
      for (const r of rows) {
        lastRowId = Number(r._rid ?? lastRowId);
        results.push(this.mapJob(r));
      }
      if (rows.length < pageSize) break;
    }
    return results;
  }

  countRunningJobsByScenario(scenarios: JobScenario[]): number {
    if (scenarios.length === 0) return 0;
    const placeholders = scenarios.map(() => '?').join(', ');
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM jobs WHERE state IN ('queued', 'running') AND scenario IN (${placeholders})`,
      )
      .get(...scenarios) as SqlRow | undefined;
    return Number(row?.cnt ?? 0);
  }

  private mapJob(row: SqlRow): JobRecord {
    return {
      id: String(row.id),
      scenario: String(row.scenario) as JobScenario,
      fp: row.fp === null || row.fp === undefined ? null : String(row.fp),
      thread_key: String(row.thread_key),
      service: row.service === null || row.service === undefined ? null : String(row.service),
      worktree: row.worktree === null || row.worktree === undefined ? null : String(row.worktree),
      state: String(row.state) as JobState,
      round: Number(row.round ?? 0),
      codex_thread:
        row.codex_thread === null || row.codex_thread === undefined ? null : String(row.codex_thread),
      heartbeat_at: Number(row.heartbeat_at ?? 0),
      result:
        row.result === null || row.result === undefined
          ? null
          : safeJsonParse<Record<string, unknown> | null>(row.result, null),
      created_at: Number(row.created_at ?? 0),
    };
  }

  // ==================== cards ====================

  upsertCard(card: Card, opts?: { resetRemoteBindings?: boolean }): Card {
    const resetRemote = Boolean(opts?.resetRemoteBindings);
    this.db
      .prepare(
        `INSERT INTO cards
         (thread_key, job_id, type, channel, lines, buttons, links, codex_thread, payload_sha, state, feishu_msg_id, grant_offer, detail, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_key) DO UPDATE SET
           job_id = excluded.job_id,
           type = excluded.type,
           channel = excluded.channel,
           lines = excluded.lines,
           buttons = excluded.buttons,
           links = excluded.links,
           codex_thread = CASE WHEN ? = 1 THEN excluded.codex_thread ELSE COALESCE(excluded.codex_thread, cards.codex_thread) END,
           payload_sha = excluded.payload_sha,
           state = excluded.state,
           feishu_msg_id = CASE WHEN ? = 1 THEN excluded.feishu_msg_id ELSE COALESCE(excluded.feishu_msg_id, cards.feishu_msg_id) END,
           grant_offer = excluded.grant_offer,
           detail = excluded.detail,
           updated_at = excluded.updated_at`,
      )
      .run(
        card.thread_key,
        card.job_id,
        card.type,
        card.channel,
        JSON.stringify(card.lines),
        JSON.stringify(card.buttons),
        JSON.stringify(card.links),
        card.codex_thread,
        card.payload_sha,
        card.state,
        card.feishu_msg_id,
        card.grant_offer ? 1 : 0,
        JSON.stringify(card.detail ?? {}),
        card.updated_at,
        resetRemote ? 1 : 0,
        resetRemote ? 1 : 0,
      );
    return this.getCard(card.thread_key)!;
  }

  getCard(threadKey: string): Card | null {
    const row = this.db.prepare('SELECT * FROM cards WHERE thread_key = ?').get(threadKey) as
      | SqlRow
      | undefined;
    return row ? this.mapCard(row) : null;
  }

  listCards(filter?: {
    channel?: CardChannel | CardChannel[];
    state?: CardState | CardState[];
    limit?: number;
  }): Card[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.channel) {
      const channels = Array.isArray(filter.channel) ? filter.channel : [filter.channel];
      if (channels.length > 0) {
        clauses.push(`channel IN (${channels.map(() => '?').join(', ')})`);
        params.push(...channels);
      }
    }
    if (filter?.state) {
      const states = Array.isArray(filter.state) ? filter.state : [filter.state];
      if (states.length > 0) {
        clauses.push(`state IN (${states.map(() => '?').join(', ')})`);
        params.push(...states);
      }
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = filter?.limit ?? 200;
    params.push(limit);
    // R27 P1-14: Always prioritize `state = 'open'` cards ahead of completed/collapsed history so
    // an older open decision is NEVER evicted from the default `/api/cards` hydration window!
    const rows = this.db
      .prepare(
        `SELECT * FROM cards ${where} ORDER BY CASE WHEN state = 'open' THEN 0 ELSE 1 END ASC, updated_at DESC LIMIT ?`,
      )
      .all(...params) as SqlRow[];
    return rows.map((r) => this.mapCard(r));
  }

  /**
   * P0-01: Applies terminal state changes with SQL predicate on expected revision and state
   * (`WHERE thread_key = ? AND payload_sha = ? AND state = 'open'` when `requireOpen` is true)
   * so a stale worker can NEVER flip a collapsed or superseded card to `done`!
   */
  updateCardState(
    threadKey: string,
    state: CardState,
    detailPatch?: Partial<CardDetail>,
    updatedAt: number = Date.now(),
    linesOverride?: string[],
    expectedPayloadSha?: string,
    requireOpen: boolean = false,
  ): { updated: boolean; card: Card | null } {
    return this.transaction(() => {
      const existing = this.getCard(threadKey);
      if (!existing) return { updated: false, card: null };
      if (expectedPayloadSha !== undefined && existing.payload_sha !== expectedPayloadSha) {
        return { updated: false, card: existing };
      }
      if (requireOpen && existing.state !== 'open') {
        return { updated: false, card: existing };
      }
      const mergedDetail: CardDetail = {
        ...existing.detail,
        ...(detailPatch ?? {}),
      };
      const nextLines = linesOverride ? linesOverride.slice(0, 5) : existing.lines;

      let res: { changes: number | bigint };
      if (expectedPayloadSha !== undefined && requireOpen) {
        res = this.db
          .prepare(
            `UPDATE cards SET state = ?, detail = ?, lines = ?, updated_at = ?
             WHERE thread_key = ? AND payload_sha = ? AND state = 'open'`,
          )
          .run(
            state,
            JSON.stringify(mergedDetail),
            JSON.stringify(nextLines),
            updatedAt,
            threadKey,
            expectedPayloadSha,
          );
      } else if (expectedPayloadSha !== undefined) {
        res = this.db
          .prepare(
            `UPDATE cards SET state = ?, detail = ?, lines = ?, updated_at = ?
             WHERE thread_key = ? AND payload_sha = ?`,
          )
          .run(
            state,
            JSON.stringify(mergedDetail),
            JSON.stringify(nextLines),
            updatedAt,
            threadKey,
            expectedPayloadSha,
          );
      } else if (requireOpen) {
        res = this.db
          .prepare(
            `UPDATE cards SET state = ?, detail = ?, lines = ?, updated_at = ?
             WHERE thread_key = ? AND state = 'open'`,
          )
          .run(state, JSON.stringify(mergedDetail), JSON.stringify(nextLines), updatedAt, threadKey);
      } else {
        res = this.db
          .prepare(
            `UPDATE cards SET state = ?, detail = ?, lines = ?, updated_at = ?
             WHERE thread_key = ?`,
          )
          .run(state, JSON.stringify(mergedDetail), JSON.stringify(nextLines), updatedAt, threadKey);
      }

      return { updated: Number(res.changes) === 1, card: this.getCard(threadKey) };
    });
  }

  setCardFeishuMsgId(threadKey: string, feishuMsgId: string | null): void {
    this.db
      .prepare('UPDATE cards SET feishu_msg_id = ? WHERE thread_key = ?')
      .run(feishuMsgId, threadKey);
  }

  listUnsentOpenInterruptCards(): Card[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM cards
         WHERE state = 'open' AND channel = 'interrupt' AND feishu_msg_id IS NULL
         ORDER BY updated_at ASC`,
      )
      .all() as SqlRow[];
    return rows
      .map((r) => this.mapCard(r))
      .filter((c) => {
        if (c.detail.alert_recovered) return false;
        if (c.detail.scenario === 's2_soc' && c.detail.alert_fp) {
          const fpRec = this.getFingerprint(c.detail.alert_fp);
          if (fpRec && fpRec.recovered_at !== null) return false;
        }
        return true;
      });
  }

  private listAllOpenCardsUncapped(): Card[] {
    const rows = this.db
      .prepare("SELECT * FROM cards WHERE state = 'open' ORDER BY updated_at DESC")
      .all() as SqlRow[];
    return rows.map((r) => this.mapCard(r));
  }

  findOpenCardsByChatId(chatId: string): Card[] {
    return this.listAllOpenCardsUncapped().filter(
      (c) => c.detail.chat_id === chatId || c.detail.freshness?.chat_id === chatId,
    );
  }

  findOpenCardsByAlertFp(fp: string): Card[] {
    return this.listAllOpenCardsUncapped().filter(
      (c) => c.detail.alert_fp === fp || c.detail.freshness?.alert_fp === fp,
    );
  }

  findOpenCardsByMeegoUrl(meegoUrl: string): Card[] {
    return this.listAllOpenCardsUncapped().filter(
      (c) => c.detail.meego_url === meegoUrl || c.detail.freshness?.meego_url === meegoUrl,
    );
  }

  getBadgeCounts(earAlert: boolean = false): {
    needs_you: number;
    fyi: number;
    interrupt: number;
    ear_alert: boolean;
  } {
    const rows = this.db
      .prepare("SELECT channel, COUNT(*) AS cnt FROM cards WHERE state = 'open' GROUP BY channel")
      .all() as SqlRow[];
    let interrupt = 0;
    let decide = 0;
    let digest = 0;
    for (const r of rows) {
      const ch = String(r.channel);
      const cnt = Number(r.cnt ?? 0);
      if (ch === 'interrupt') interrupt += cnt;
      else if (ch === 'decide') decide += cnt;
      else if (ch === 'digest') digest += cnt;
    }
    return {
      needs_you: interrupt + decide,
      fyi: digest,
      interrupt,
      ear_alert: earAlert,
    };
  }

  private mapCard(row: SqlRow): Card {
    return {
      thread_key: String(row.thread_key),
      job_id: row.job_id === null || row.job_id === undefined ? null : String(row.job_id),
      type: String(row.type) as CardType,
      channel: String(row.channel) as CardChannel,
      lines: safeJsonParse<string[]>(row.lines, []),
      buttons: safeJsonParse<CardButton[]>(row.buttons, []),
      links: safeJsonParse<Record<string, string>>(row.links, {}),
      codex_thread:
        row.codex_thread === null || row.codex_thread === undefined ? null : String(row.codex_thread),
      payload_sha: String(row.payload_sha ?? ''),
      state: String(row.state ?? 'open') as CardState,
      feishu_msg_id:
        row.feishu_msg_id === null || row.feishu_msg_id === undefined
          ? null
          : String(row.feishu_msg_id),
      grant_offer: Number(row.grant_offer ?? 0) !== 0,
      detail: safeJsonParse<CardDetail>(row.detail, {}),
      updated_at: Number(row.updated_at ?? 0),
    };
  }

  // ==================== ledger (two-phase claim + per-descriptor undo claim) ====================

  insertLedgerIdempotent(
    record: LedgerRecord & { claim_status?: ClaimStatus; record_kind?: LedgerRecordKind },
  ): { inserted: boolean; record: ExtendedLedgerRecord } {
    const claimStatus: ClaimStatus = record.claim_status ?? 'done';
    const recordKind: LedgerRecordKind = record.record_kind ?? 'decision';
    return this.transaction(() => {
      const res = this.db
        .prepare(
          `INSERT OR IGNORE INTO ledger
           (id, thread_key, choice, ops, payload_sha, idem_key, via, decided_at, executed_at, outcome, receipt, undo, claim_status, record_kind)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          record.thread_key,
          record.choice,
          JSON.stringify(record.ops),
          record.payload_sha,
          record.idem_key,
          record.via,
          record.decided_at,
          record.executed_at,
          record.outcome,
          JSON.stringify(record.receipt ?? {}),
          record.undo === null ? null : JSON.stringify(record.undo),
          claimStatus,
          recordKind,
        );
      if (Number(res.changes) === 0) {
        const existing = this.getLedgerByIdemKey(record.idem_key)!;
        // R4-06: Atomically reclaim/release a legacy cancelled, never-executed row occupying the original `idem_key`!
        if (existing.claim_status === 'cancelled' && existing.executed_at === null) {
          const releasedKey = `${existing.idem_key}:cancelled:${existing.id}`;
          const nextReceipt = {
            ...existing.receipt,
            original_idem_key:
              typeof existing.receipt.original_idem_key === 'string'
                ? existing.receipt.original_idem_key
                : existing.idem_key,
          };
          this.db
            .prepare(
              `UPDATE ledger SET idem_key = ?, receipt = ?
               WHERE id = ? AND claim_status = 'cancelled' AND executed_at IS NULL`,
            )
            .run(releasedKey, JSON.stringify(nextReceipt), existing.id);

          const retryRes = this.db
            .prepare(
              `INSERT OR IGNORE INTO ledger
               (id, thread_key, choice, ops, payload_sha, idem_key, via, decided_at, executed_at, outcome, receipt, undo, claim_status, record_kind)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              record.id,
              record.thread_key,
              record.choice,
              JSON.stringify(record.ops),
              record.payload_sha,
              record.idem_key,
              record.via,
              record.decided_at,
              record.executed_at,
              record.outcome,
              JSON.stringify(record.receipt ?? {}),
              record.undo === null ? null : JSON.stringify(record.undo),
              claimStatus,
              recordKind,
            );
          if (Number(retryRes.changes) === 1) {
            return { inserted: true, record: this.getLedger(record.id)! };
          }
        }
        return { inserted: false, record: this.getLedgerByIdemKey(record.idem_key) ?? existing };
      }
      return { inserted: true, record: this.getLedger(record.id)! };
    });
  }

  /**
   * P0-01 & R2-02: Returns any non-cancelled DECISION ledger row for `(thread_key, payload_sha)`.
   * Calibration vote records (`record_kind = 'calibration'`) and cancelled pending reservations
   * NEVER block the card's single decision claim!
   */
  getLedgerForRevision(threadKey: string, payloadSha: string): ExtendedLedgerRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM ledger
         WHERE thread_key = ?
           AND payload_sha = ?
           AND COALESCE(record_kind, 'decision') = 'decision'
           AND COALESCE(claim_status, 'done') != 'cancelled'
         ORDER BY rowid ASC LIMIT 1`,
      )
      .get(threadKey, payloadSha) as SqlRow | undefined;
    return row ? this.mapLedger(row) : null;
  }

  /**
   * R4-03: Authoritative alert-episode & recovery freshness check in SQLite.
   * For ANY actionable SOC card carrying `alert_fp`, REQUIRES a finite positive `episode_gen` AND a
   * matching non-recovered fingerprint row at that exact generation (fail closed on legacy generation-less cards!).
   */
  checkCardAlertFreshness(card: Card): { fresh: true } | { fresh: false; reason: string; recovered?: boolean } {
    const alertFp = card.detail.alert_fp ?? card.detail.freshness?.alert_fp;
    if (!alertFp) return { fresh: true };
    if (card.detail.alert_recovered === true) {
      return { fresh: false, reason: '告警已自动恢复', recovered: true };
    }
    const expectedGen = card.detail.episode_gen ?? card.detail.freshness?.episode_gen;
    if (typeof expectedGen !== 'number' || !Number.isFinite(expectedGen) || expectedGen <= 0) {
      return {
        fresh: false,
        reason: '告警卡片缺少周期代数（episode_gen），需重新确认',
        recovered: false,
      };
    }
    const fpRec = this.getFingerprint(alertFp);
    if (!fpRec) {
      return { fresh: false, reason: '告警周期状态不存在，需重新确认', recovered: false };
    }
    if (fpRec.recovered_at !== null && fpRec.recovered_at !== undefined) {
      return { fresh: false, reason: '告警已自动恢复', recovered: true };
    }
    if (fpRec.episode_gen !== expectedGen) {
      return { fresh: false, reason: '告警已进入新周期', recovered: false };
    }
    return { fresh: true };
  }

  /**
   * R4-03: Verifies inside SQLite that the fingerprint is CURRENTLY in the recovered state matching
   * `(episodeGen, recoveredAt)` so a delayed recovery worker NEVER overwrites a newer active episode!
   */
  verifyRecoveryCurrent(
    fp: string,
    expected?: { episodeGen?: number; recoveredAt?: number },
  ): boolean {
    const fpRec = this.getFingerprint(fp);
    if (!fpRec || fpRec.recovered_at === null || fpRec.recovered_at === undefined) {
      return false;
    }
    if (expected?.episodeGen !== undefined && fpRec.episode_gen !== expected.episodeGen) {
      return false;
    }
    if (expected?.recoveredAt !== undefined && fpRec.recovered_at !== expected.recoveredAt) {
      return false;
    }
    return true;
  }

  /**
   * R4-03: Atomically verifies recovery currency and upserts the card in ONE SQLite transaction.
   */
  upsertCardIfRecoveryCurrent(
    card: Card,
    recovery: { fp: string; episodeGen?: number; recoveredAt?: number },
  ): Card | null {
    return this.transaction(() => {
      if (!this.verifyRecoveryCurrent(recovery.fp, recovery)) {
        return null;
      }
      return this.upsertCard(card);
    });
  }

  private cancelPendingRowsInTx(
    rows: Array<{ id: string; idem_key: string; receipt: unknown }>,
    reason: string,
  ): number {
    let count = 0;
    const stmt = this.db.prepare(
      `UPDATE ledger
       SET claim_status = 'cancelled',
           outcome = 'failed',
           idem_key = ?,
           receipt = ?
       WHERE id = ? AND claim_status = 'pending'`,
    );
    for (const r of rows) {
      const existingReceipt = safeJsonParse<Record<string, unknown>>(r.receipt, {});
      const originalIdemKey =
        typeof existingReceipt.original_idem_key === 'string'
          ? existingReceipt.original_idem_key
          : r.idem_key;
      const releasedIdemKey = r.idem_key.includes(':cancelled:')
        ? r.idem_key
        : `${r.idem_key}:cancelled:${r.id}`;
      const nextReceipt = {
        ...existingReceipt,
        cancelled: true,
        reason,
        original_idem_key: originalIdemKey,
      };
      const res = stmt.run(releasedIdemKey, JSON.stringify(nextReceipt), r.id);
      count += Number(res.changes);
    }
    return count;
  }

  /**
   * P0-01 Phase 2 & R4-03: Atomically promotes a `pending` pre-execution reservation to `executing`
   * ONLY IF:
   * - the card is STILL `state = 'open'` at `expectedPayloadSha`,
   * - the pending claim was NOT cancelled by a concurrent collapse/upgrade, AND
   * - for alert-backed cards (`checkAlertFreshness !== false`), the fingerprint has NOT recovered or changed episode_gen!
   */
  promotePendingDecisionToExecuting(
    ledgerId: string,
    threadKey: string,
    expectedPayloadSha: string,
    opts?: { checkAlertFreshness?: boolean; now?: number },
  ): { promoted: boolean; card: Card | null; staleAlert?: boolean; staleReason?: string } {
    return this.transaction(() => {
      const currentCard = this.getCard(threadKey);
      if (!currentCard || currentCard.state !== 'open' || currentCard.payload_sha !== expectedPayloadSha) {
        const pendingRows = this.db
          .prepare(`SELECT id, idem_key, receipt FROM ledger WHERE id = ? AND claim_status = 'pending'`)
          .all(ledgerId) as Array<{ id: string; idem_key: string; receipt: unknown }>;
        this.cancelPendingRowsInTx(pendingRows, 'stale_or_closed_card');
        return { promoted: false, card: currentCard };
      }

      if (opts?.checkAlertFreshness !== false) {
        const alertCheck = this.checkCardAlertFreshness(currentCard);
        if (!alertCheck.fresh) {
          const ts = opts?.now ?? Date.now();
          const pendingRows = this.db
            .prepare(`SELECT id, idem_key, receipt FROM ledger WHERE id = ? AND claim_status = 'pending'`)
            .all(ledgerId) as Array<{ id: string; idem_key: string; receipt: unknown }>;
          this.cancelPendingRowsInTx(pendingRows, alertCheck.reason);
          this.updateCardState(
            threadKey,
            'collapsed',
            {
              collapse_reason: alertCheck.reason,
              ...(alertCheck.recovered ? { alert_recovered: true } : {}),
              last_outcome: 'failed',
            },
            ts,
            undefined,
            expectedPayloadSha,
            true,
          );
          return {
            promoted: false,
            staleAlert: true,
            staleReason: alertCheck.reason,
            card: this.getCard(threadKey),
          };
        }
      }

      const res = this.db
        .prepare(
          `UPDATE ledger
           SET claim_status = 'executing'
           WHERE id = ?
             AND claim_status = 'pending'
             AND EXISTS (
               SELECT 1 FROM cards
               WHERE thread_key = ? AND payload_sha = ? AND state = 'open'
             )`,
        )
        .run(ledgerId, threadKey, expectedPayloadSha);

      const promoted = Number(res.changes) === 1;
      if (!promoted) {
        const pendingRows = this.db
          .prepare(`SELECT id, idem_key, receipt FROM ledger WHERE id = ? AND claim_status = 'pending'`)
          .all(ledgerId) as Array<{ id: string; idem_key: string; receipt: unknown }>;
        this.cancelPendingRowsInTx(pendingRows, 'stale_or_closed_card');
      }
      return { promoted, card: this.getCard(threadKey) };
    });
  }

  /**
   * P0-01 & R4-06: Atomically cancels any `pending` pre-execution reservation for `threadKey`
   * (optionally filtered to `oldPayloadSha`) while releasing the unique `idem_key` (preserving
   * `original_idem_key` in receipt) so never-executed reservations NEVER block later retries!
   */
  cancelPendingDecisions(threadKey: string, reason: string, oldPayloadSha?: string): number {
    return this.transaction(() => {
      const rows = (
        oldPayloadSha !== undefined
          ? this.db
              .prepare(
                `SELECT id, idem_key, receipt FROM ledger
                 WHERE thread_key = ? AND payload_sha = ? AND claim_status = 'pending'`,
              )
              .all(threadKey, oldPayloadSha)
          : this.db
              .prepare(
                `SELECT id, idem_key, receipt FROM ledger
                 WHERE thread_key = ? AND claim_status = 'pending'`,
              )
              .all(threadKey)
      ) as Array<{ id: string; idem_key: string; receipt: unknown }>;
      return this.cancelPendingRowsInTx(rows, reason);
    });
  }

  /**
   * R3-07: Conditionally deletes an unstarted `pending` pre-execution reservation (e.g. when a
   * freshness probe throws or returns `unavailable`), never touching an `executing` or `done` row!
   */
  releasePendingDecision(ledgerId: string): boolean {
    const res = this.db
      .prepare(`DELETE FROM ledger WHERE id = ? AND claim_status = 'pending'`)
      .run(ledgerId);
    return Number(res.changes) === 1;
  }

  /**
   * R3-07 & R4-06: Under the exclusive runtime flock lock at startup, cancels stale `pending` reservations
   * left behind by a dead prior process while releasing their unique `idem_key` (retaining cancellation history
   * + `original_idem_key` in receipt) so retrying the exact same button/revision/edits after restart succeeds!
   */
  cancelStalePendingDecisions(reason: string = 'runtime_restart_stale_pending'): number {
    return this.transaction(() => {
      const rows = this.db
        .prepare(`SELECT id, idem_key, receipt FROM ledger WHERE claim_status = 'pending'`)
        .all() as Array<{ id: string; idem_key: string; receipt: unknown }>;
      const cancelled = this.cancelPendingRowsInTx(rows, reason);
      // R4-06: Also release `idem_key` on any pre-existing cancelled never-executed rows!
      this.releaseCancelledNeverExecutedIdemKeysInTx();
      return cancelled;
    });
  }

  /**
   * R3-21: Atomically merges a single undo descriptor by `id` inside SQLite so forward execution
   * NEVER clobbers persisted undo state with a stale in-memory array!
   */
  upsertUndoDescriptor(
    ledgerId: string,
    descriptor: StatefulUndoDescriptor,
    patch?: {
      receipt?: Record<string, unknown>;
      outcome?: LedgerOutcome;
      claim_status?: ClaimStatus;
    },
  ): StatefulUndoDescriptor[] | null {
    return this.transaction(() => {
      const existing = this.getLedger(ledgerId);
      if (!existing) return null;
      const list = (existing.undo ?? []).map((d, idx) => ({
        ...d,
        id: d.id ?? `undo_${idx}_${d.op}`,
      })) as StatefulUndoDescriptor[];
      const targetId = descriptor.id ?? `undo_${list.length}_${descriptor.op}`;
      const normalized: StatefulUndoDescriptor = { ...descriptor, id: targetId };
      const idx = list.findIndex((d) => d.id === targetId);
      if (idx >= 0) {
        const cur = list[idx]!;
        list[idx] = {
          ...normalized,
          undone: cur.undone || normalized.undone,
          undone_at: cur.undone_at ?? normalized.undone_at,
          status: cur.status === 'undone' || cur.status === 'undoing' ? cur.status : (normalized.status ?? 'pending'),
        };
      } else {
        list.push(normalized);
      }
      this.db
        .prepare(
          `UPDATE ledger
           SET undo = ?,
               receipt = ?,
               outcome = ?,
               claim_status = ?
           WHERE id = ?`,
        )
        .run(
          JSON.stringify(list),
          JSON.stringify(patch?.receipt ?? existing.receipt ?? {}),
          patch?.outcome ?? existing.outcome,
          patch?.claim_status ?? existing.claim_status,
          ledgerId,
        );
      return list;
    });
  }

  /**
   * P1-12: Atomically claims ONE undo descriptor (`pending` -> `undoing`) in SQLite BEFORE I/O
   * so two concurrent `POST /api/undo/:id` requests NEVER double-execute the same reversal!
   */
  claimUndoDescriptor(
    ledgerId: string,
    descriptorId: string,
  ): { claimed: boolean; descriptor: StatefulUndoDescriptor | null } {
    return this.transaction(() => {
      const ledger = this.getLedger(ledgerId);
      if (!ledger || !ledger.undo) return { claimed: false, descriptor: null };
      const list = ledger.undo.map((d, idx) => ({
        ...d,
        id: d.id ?? `undo_${idx}_${d.op}`,
      })) as StatefulUndoDescriptor[];
      const target = list.find((d) => d.id === descriptorId);
      if (!target) return { claimed: false, descriptor: null };
      if (target.irreversible || target.undone || target.status === 'undoing' || target.status === 'undone') {
        return { claimed: false, descriptor: target };
      }
      target.status = 'undoing';
      this.db
        .prepare('UPDATE ledger SET undo = ? WHERE id = ?')
        .run(JSON.stringify(list), ledgerId);
      return { claimed: true, descriptor: target };
    });
  }

  /**
   * P1-12 & R4-07: Atomically persists a single descriptor's reversal result by ID without clobbering
   * concurrent updates to other descriptors. Preserves `uncertain` undo state (NEVER resetting back to `pending`!).
   */
  finalizeUndoDescriptor(
    ledgerId: string,
    descriptorId: string,
    result: { ok: boolean; undoneAt?: number; uncertain?: boolean; receipt?: Record<string, unknown> },
  ): StatefulUndoDescriptor[] | null {
    return this.transaction(() => {
      const ledger = this.getLedger(ledgerId);
      if (!ledger || !ledger.undo) return null;
      const list = ledger.undo.map((d, idx) => ({
        ...d,
        id: d.id ?? `undo_${idx}_${d.op}`,
      })) as StatefulUndoDescriptor[];
      const target = list.find((d) => d.id === descriptorId);
      if (!target) return list;
      if (result.ok) {
        target.undone = true;
        target.undone_at = result.undoneAt ?? Date.now();
        target.status = 'undone';
        delete target.undo_state;
        if (result.receipt) target.undo_receipt = result.receipt;
      } else if (result.uncertain) {
        target.undone = false;
        target.status = 'uncertain';
        target.undo_state = 'uncertain';
        if (result.receipt) target.undo_receipt = result.receipt;
      } else {
        target.undone = false;
        // R27 P1-8: Never regress a previously uncertain undo descriptor back to `'pending'`!
        target.status = target.undo_state === 'uncertain' ? 'uncertain' : 'pending';
      }
      this.db
        .prepare('UPDATE ledger SET undo = ? WHERE id = ?')
        .run(JSON.stringify(list), ledgerId);
      return list;
    });
  }

  /**
   * R27 P1-8: Reconciles any `status: 'undoing'` descriptors stranded by a mid-I/O engine crash/restart!
   * Converts orphaned `'undoing'` descriptors to `'uncertain'` (`undo_state = 'uncertain'`) and elevates
   * the parent ledger entry to `outcome = 'unknown'` (`receipt.undo_uncertain = true`) so uncertainty
   * about whether the external reversal committed is preserved AND future Undo attempts are not stuck
   * behind `'undo_in_progress'`.
   */
  recoverOrphanedUndoDescriptors(): LedgerRecord[] {
    return this.transaction(() => {
      const rows = this.db
        .prepare("SELECT * FROM ledger WHERE undo IS NOT NULL AND undo LIKE '%\"undoing\"%'")
        .all() as SqlRow[];
      const recovered: LedgerRecord[] = [];
      for (const row of rows) {
        const ledger = this.mapLedger(row);
        if (!ledger.undo || ledger.undo.length === 0) continue;
        let touched = false;
        const nextList = ledger.undo.map((d, idx) => {
          const item: StatefulUndoDescriptor = {
            ...(d as StatefulUndoDescriptor),
            id: d.id ?? `undo_${idx}_${d.op}`,
          };
          if (item.status === 'undoing' && !item.undone && !item.irreversible) {
            touched = true;
            item.status = 'uncertain';
            item.undo_state = 'uncertain';
            item.undo_receipt = {
              ...(item.undo_receipt ?? {}),
              interrupted_on_restart: true,
            };
          }
          return item;
        });
        if (!touched) continue;
        const prevReceipt = ledger.receipt ?? {};
        const forwardWasUnknown =
          ledger.outcome === 'unknown' && prevReceipt.undo_only_unknown !== true;
        const nextReceipt: Record<string, unknown> = {
          ...prevReceipt,
          undo_uncertain: true,
          ...(forwardWasUnknown ? {} : { undo_only_unknown: true }),
        };
        this.db
          .prepare('UPDATE ledger SET outcome = ?, receipt = ?, undo = ? WHERE id = ?')
          .run('unknown', JSON.stringify(nextReceipt), JSON.stringify(nextList), ledger.id);
        const updated = this.getLedger(ledger.id);
        if (updated) recovered.push(updated);
      }
      return recovered;
    });
  }

  deleteLedger(id: string): boolean {
    const res = this.db.prepare('DELETE FROM ledger WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  updateLedgerResult(
    id: string,
    patch: {
      executed_at?: number | null;
      outcome: LedgerOutcome;
      receipt?: Record<string, unknown>;
      undo?: UndoDescriptor[] | null;
      claim_status?: ClaimStatus;
    },
  ): ExtendedLedgerRecord | null {
    const existing = this.getLedger(id);
    if (!existing) return null;
    const executedAt = patch.executed_at !== undefined ? patch.executed_at : existing.executed_at;
    const receipt = patch.receipt !== undefined ? patch.receipt : existing.receipt;
    const undo = patch.undo !== undefined ? patch.undo : existing.undo;
    const claimStatus = patch.claim_status ?? existing.claim_status;
    this.db
      .prepare(
        `UPDATE ledger SET executed_at = ?, outcome = ?, receipt = ?, undo = ?, claim_status = ? WHERE id = ?`,
      )
      .run(
        executedAt,
        patch.outcome,
        JSON.stringify(receipt ?? {}),
        undo === null ? null : JSON.stringify(undo),
        claimStatus,
        id,
      );
    return this.getLedger(id);
  }

  getLedger(id: string): ExtendedLedgerRecord | null {
    const row = this.db.prepare('SELECT * FROM ledger WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? this.mapLedger(row) : null;
  }

  getLedgerByIdemKey(idemKey: string): ExtendedLedgerRecord | null {
    const row = this.db.prepare('SELECT * FROM ledger WHERE idem_key = ?').get(idemKey) as
      | SqlRow
      | undefined;
    return row ? this.mapLedger(row) : null;
  }

  listLedger(limit: number = 100): ExtendedLedgerRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM ledger
         WHERE COALESCE(record_kind, 'decision') = 'decision'
           AND COALESCE(claim_status, 'done') != 'cancelled'
         ORDER BY decided_at DESC, rowid DESC LIMIT ?`,
      )
      .all(limit) as SqlRow[];
    return rows.map((r) => this.mapLedger(r));
  }

  private mapLedger(row: SqlRow): ExtendedLedgerRecord {
    return {
      id: String(row.id),
      thread_key: String(row.thread_key),
      choice: String(row.choice),
      ops: safeJsonParse<ExecutionOp[]>(row.ops, []),
      payload_sha: String(row.payload_sha ?? ''),
      idem_key: String(row.idem_key),
      via: String(row.via) as DecisionVia,
      decided_at: Number(row.decided_at ?? 0),
      executed_at:
        row.executed_at === null || row.executed_at === undefined ? null : Number(row.executed_at),
      outcome: String(row.outcome) as LedgerOutcome,
      receipt: safeJsonParse<Record<string, unknown>>(row.receipt, {}),
      undo:
        row.undo === null || row.undo === undefined
          ? null
          : safeJsonParse<UndoDescriptor[] | null>(row.undo, null),
      claim_status: String(row.claim_status ?? 'done') as ClaimStatus,
      record_kind: String(row.record_kind ?? 'decision') as LedgerRecordKind,
    };
  }

  // ==================== unedited-approval streak ====================

  recordGrantApprovalEvent(
    threadKey: string,
    kind: GrantKind,
    target: string,
    uneditedOk: boolean,
    at: number = Date.now(),
  ): void {
    const key = `grant_streak:${kind}:${target}`;
    this.recordMetric(threadKey, key, uneditedOk ? 1 : 0, at);
  }

  breakGrantStreak(
    threadKey: string,
    kind: GrantKind,
    target: string,
    at: number = Date.now(),
  ): void {
    this.recordGrantApprovalEvent(threadKey, kind, target, false, at);
  }

  getUneditedApprovalStreak(kind: GrantKind, target: string): number {
    const key = `grant_streak:${kind}:${target}`;
    const rows = this.db
      .prepare('SELECT v FROM metrics WHERE k = ? ORDER BY rowid DESC LIMIT 100')
      .all(key) as SqlRow[];
    let streak = 0;
    for (const row of rows) {
      if (Number(row.v) === 1) {
        streak += 1;
      } else {
        break;
      }
    }
    return streak;
  }

  // ==================== grants ====================

  upsertGrant(grant: GrantRecord, now: number = Date.now()): GrantRecord {
    const day = formatDay(now);
    return this.transaction(() => {
      const existing = this.db
        .prepare('SELECT used_today, used_day FROM grants WHERE kind = ? AND target = ?')
        .get(grant.kind, grant.target) as SqlRow | undefined;

      const preservedUsed =
        existing && String(existing.used_day ?? '') === day
          ? Math.max(Number(existing.used_today ?? 0), grant.used_today)
          : grant.used_today;

      this.db
        .prepare(
          `INSERT INTO grants (kind, target, granted_at, expires_at, daily_cap, used_today, used_day)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(kind, target) DO UPDATE SET
             granted_at = excluded.granted_at,
             expires_at = excluded.expires_at,
             daily_cap = excluded.daily_cap,
             used_today = excluded.used_today,
             used_day = excluded.used_day`,
        )
        .run(
          grant.kind,
          grant.target,
          grant.granted_at,
          grant.expires_at,
          grant.daily_cap,
          preservedUsed,
          day,
        );
      return this.getGrant(grant.kind, grant.target, now)!;
    });
  }

  getGrant(kind: GrantKind, target: string, now: number = Date.now()): GrantRecord | null {
    const row = this.db
      .prepare('SELECT * FROM grants WHERE kind = ? AND target = ?')
      .get(kind, target) as SqlRow | undefined;
    if (!row) return null;
    const today = formatDay(now);
    const usedDay = String(row.used_day ?? '');
    const usedToday = usedDay === today ? Number(row.used_today ?? 0) : 0;
    return {
      kind: String(row.kind) as GrantKind,
      target: String(row.target),
      granted_at: Number(row.granted_at ?? 0),
      expires_at: Number(row.expires_at ?? 0),
      daily_cap: Number(row.daily_cap ?? 0),
      used_today: usedToday,
    };
  }

  getActiveGrant(kind: GrantKind, target: string, now: number = Date.now()): GrantRecord | null {
    const g = this.getGrant(kind, target, now);
    if (!g) return null;
    if (g.expires_at <= now) return null;
    return g;
  }

  consumeGrantQuota(kind: GrantKind, target: string, now: number = Date.now()): boolean {
    return this.consumeAllGrantQuotas([{ kind, target }], now);
  }

  consumeAllGrantQuotas(
    requirements: Array<{ kind: GrantKind; target: string }>,
    now: number = Date.now(),
  ): boolean {
    if (requirements.length === 0) return false;
    return this.transaction(() => {
      const today = formatDay(now);
      const unique = new Map<string, { kind: GrantKind; target: string }>();
      for (const req of requirements) {
        unique.set(`${req.kind}:${req.target}`, req);
      }

      const verified: Array<{ kind: GrantKind; target: string; nextUsed: number }> = [];
      for (const req of unique.values()) {
        const row = this.db
          .prepare('SELECT * FROM grants WHERE kind = ? AND target = ?')
          .get(req.kind, req.target) as SqlRow | undefined;
        if (!row) return false;
        const expiresAt = Number(row.expires_at ?? 0);
        if (expiresAt <= now) return false;
        const dailyCap = Number(row.daily_cap ?? 0);
        const usedDay = String(row.used_day ?? '');
        const currentUsed = usedDay === today ? Number(row.used_today ?? 0) : 0;
        if (currentUsed >= dailyCap) return false;
        verified.push({ kind: req.kind, target: req.target, nextUsed: currentUsed + 1 });
      }

      const updateStmt = this.db.prepare(
        'UPDATE grants SET used_today = ?, used_day = ? WHERE kind = ? AND target = ?',
      );
      for (const item of verified) {
        updateStmt.run(item.nextUsed, today, item.kind, item.target);
      }
      return true;
    });
  }

  deleteGrant(kind: GrantKind, target: string): boolean {
    const res = this.db
      .prepare('DELETE FROM grants WHERE kind = ? AND target = ?')
      .run(kind, target);
    return Number(res.changes) > 0;
  }

  listGrants(opts?: { activeOnly?: boolean; now?: number }): GrantRecord[] {
    const now = opts?.now ?? Date.now();
    const today = formatDay(now);
    const sql = opts?.activeOnly
      ? 'SELECT * FROM grants WHERE expires_at > ? ORDER BY granted_at DESC'
      : 'SELECT * FROM grants ORDER BY granted_at DESC';
    const rows = (opts?.activeOnly ? this.db.prepare(sql).all(now) : this.db.prepare(sql).all()) as SqlRow[];
    return rows.map((row) => ({
      kind: String(row.kind) as GrantKind,
      target: String(row.target),
      granted_at: Number(row.granted_at ?? 0),
      expires_at: Number(row.expires_at ?? 0),
      daily_cap: Number(row.daily_cap ?? 0),
      used_today: String(row.used_day ?? '') === today ? Number(row.used_today ?? 0) : 0,
    }));
  }

  // ==================== waits ====================

  upsertWait(wait: WaitRecord): WaitRecord {
    this.db
      .prepare(
        `INSERT INTO waits (job_id, chat_id, after_msg_id, deadline, nudged, target_user, thread_id, sent_at, claim_job_id, claim_reply_msg_id, claimed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)
         ON CONFLICT(job_id) DO UPDATE SET
           chat_id = excluded.chat_id,
           after_msg_id = excluded.after_msg_id,
           deadline = excluded.deadline,
           nudged = excluded.nudged,
           target_user = COALESCE(excluded.target_user, waits.target_user),
           thread_id = COALESCE(excluded.thread_id, waits.thread_id),
           sent_at = COALESCE(excluded.sent_at, waits.sent_at),
           claim_job_id = CASE WHEN waits.after_msg_id != excluded.after_msg_id THEN NULL ELSE waits.claim_job_id END,
           claim_reply_msg_id = CASE WHEN waits.after_msg_id != excluded.after_msg_id THEN NULL ELSE waits.claim_reply_msg_id END,
           claimed_at = CASE WHEN waits.after_msg_id != excluded.after_msg_id THEN NULL ELSE waits.claimed_at END`,
      )
      .run(
        wait.job_id,
        wait.chat_id,
        wait.after_msg_id,
        wait.deadline,
        wait.nudged,
        wait.target_user ?? null,
        wait.thread_id ?? null,
        wait.sent_at ?? null,
      );
    return this.getWait(wait.job_id)!;
  }

  getWait(jobId: string): WaitRecord | null {
    const row = this.db.prepare('SELECT * FROM waits WHERE job_id = ?').get(jobId) as
      | SqlRow
      | undefined;
    return row ? this.mapWait(row) : null;
  }

  listWaits(): WaitRecord[] {
    const rows = this.db.prepare('SELECT * FROM waits ORDER BY deadline ASC').all() as SqlRow[];
    return rows.map((r) => this.mapWait(r));
  }

  listWaitsByChat(chatId: string): WaitRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM waits WHERE chat_id = ? ORDER BY COALESCE(sent_at, 0) ASC, deadline ASC')
      .all(chatId) as SqlRow[];
    return rows.map((r) => this.mapWait(r));
  }

  listExpiredWaits(now: number = Date.now()): WaitRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM waits WHERE deadline <= ? ORDER BY deadline ASC')
      .all(now) as SqlRow[];
    return rows.map((r) => this.mapWait(r));
  }

  markWaitNudged(jobId: string, newDeadline: number): void {
    this.db
      .prepare('UPDATE waits SET nudged = nudged + 1, deadline = ? WHERE job_id = ?')
      .run(newDeadline, jobId);
  }

  deleteWait(jobId: string): boolean {
    const res = this.db.prepare('DELETE FROM waits WHERE job_id = ?').run(jobId);
    return Number(res.changes) > 0;
  }

  /**
   * R3-16 & R4-12: Lists DM waits whose canonical `oc_...` chat_id is pending resolution
   * (including BOTH empty/null `chat_id` AND legacy rows storing `ou_...` in `chat_id`!).
   */
  listUnresolvedWaits(): WaitRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM waits
         WHERE (chat_id IS NULL OR chat_id = '' OR chat_id LIKE 'ou_%')
           AND after_msg_id != ''
         ORDER BY COALESCE(sent_at, 0) ASC`,
      )
      .all() as SqlRow[];
    return rows.map((r) => this.mapWait(r));
  }

  /**
   * R4-12: Conditions chat_id healing on the exact original outbound anchor `after_msg_id`
   * so a late lookup NEVER overwrites a replacement wait!
   */
  updateWaitChatId(
    jobId: string,
    canonicalChatId: string,
    expectedAfterMsgId?: string,
  ): boolean {
    const res =
      expectedAfterMsgId !== undefined
        ? this.db
            .prepare('UPDATE waits SET chat_id = ? WHERE job_id = ? AND after_msg_id = ?')
            .run(canonicalChatId, jobId, expectedAfterMsgId)
        : this.db
            .prepare('UPDATE waits SET chat_id = ? WHERE job_id = ?')
            .run(canonicalChatId, jobId);
    return Number(res.changes) === 1;
  }

  /**
   * R4-13: Lists queued `wait_reply` continuation jobs whose retry backoff has elapsed (`next_retry_at <= now`).
   */
  listDueRetryableWaitJobs(now: number = Date.now()): JobRecord[] {
    const queued = this.listAllJobsByStates(['queued']);
    return queued.filter((job) => {
      const work = job.result?.pending_work as { kind?: string } | undefined;
      if (!work || work.kind !== 'wait_reply') return false;
      const nextRetryAt = job.result?.next_retry_at;
      if (typeof nextRetryAt === 'number' && Number.isFinite(nextRetryAt)) {
        return nextRetryAt <= now;
      }
      return true;
    });
  }

  /**
   * R4-13: Finds any `queued` or `running` `wait_reply` continuation job reserving `(waitJobId, afterMsgId)`
   * (optionally excluding `excludeJobId` so a retrying continuation does not block itself).
   */
  findActiveWaitContinuation(
    waitJobId: string,
    afterMsgId: string,
    excludeJobId?: string,
  ): JobRecord | null {
    const active = this.listAllJobsByStates(['queued', 'running']);
    return (
      active.find((job) => {
        if (excludeJobId && job.id === excludeJobId) return false;
        const work = job.result?.pending_work as
          | { kind?: string; wait?: { job_id?: string; after_msg_id?: string } }
          | undefined;
        return (
          work?.kind === 'wait_reply' &&
          work.wait?.job_id === waitJobId &&
          work.wait?.after_msg_id === afterMsgId
        );
      }) ?? null
    );
  }

  /**
   * R4-13: Returns true if any `queued` or `running` `wait_reply` continuation job is pending
   * (including sitting in retry backoff) for the exact `(waitJobId, afterMsgId)` outbound anchor.
   */
  hasQueuedWaitContinuation(
    waitJobId: string,
    afterMsgId: string,
    excludeJobId?: string,
  ): boolean {
    return this.findActiveWaitContinuation(waitJobId, afterMsgId, excludeJobId) !== null;
  }

  /**
   * R4-13: Atomically claims an open wait for a specific continuation job + reply message,
   * conditioned on `(job_id, after_msg_id)` matching, `claim_job_id IS NULL`, AND no OTHER
   * queued/retrying continuation job reserving the anchor!
   */
  claimWaitContinuation(
    waitJobId: string,
    outboundAnchor: string,
    continuationJobId: string,
    replyMsgId: string,
    now: number = Date.now(),
  ): boolean {
    return this.transaction(() => {
      if (this.hasQueuedWaitContinuation(waitJobId, outboundAnchor, continuationJobId)) {
        return false;
      }
      const res = this.db
        .prepare(
          `UPDATE waits
           SET claim_job_id = ?, claim_reply_msg_id = ?, claimed_at = ?
           WHERE job_id = ?
             AND after_msg_id = ?
             AND (claim_job_id IS NULL OR claim_job_id = '')`,
        )
        .run(continuationJobId, replyMsgId, now, waitJobId, outboundAnchor);
      return Number(res.changes) === 1;
    });
  }

  /**
   * R4-13: Deletes the wait ONLY IF `(job_id, after_msg_id, claim_job_id)` match the finalizing continuation!
   */
  finalizeWaitContinuation(
    waitJobId: string,
    outboundAnchor: string,
    continuationJobId: string,
  ): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM waits
         WHERE job_id = ? AND after_msg_id = ? AND claim_job_id = ?`,
      )
      .run(waitJobId, outboundAnchor, continuationJobId);
    return Number(res.changes) === 1;
  }

  /**
   * R4-13: Clears claim columns on failure while retaining the wait (and saved reply) for retry!
   */
  releaseWaitContinuation(
    waitJobId: string,
    outboundAnchor: string,
    continuationJobId: string,
  ): boolean {
    const res = this.db
      .prepare(
        `UPDATE waits
         SET claim_job_id = NULL, claim_reply_msg_id = NULL, claimed_at = NULL
         WHERE job_id = ? AND after_msg_id = ? AND claim_job_id = ?`,
      )
      .run(waitJobId, outboundAnchor, continuationJobId);
    return Number(res.changes) === 1;
  }

  /**
   * R4-13: Releases orphaned wait claims at startup recovery whose `claim_job_id` is no longer active.
   */
  releaseStaleWaitClaims(activeJobIds: ReadonlySet<string> = new Set()): number {
    return this.transaction(() => {
      const rows = this.db
        .prepare(`SELECT job_id, claim_job_id FROM waits WHERE claim_job_id IS NOT NULL AND claim_job_id != ''`)
        .all() as SqlRow[];
      let released = 0;
      const clearStmt = this.db.prepare(
        `UPDATE waits SET claim_job_id = NULL, claim_reply_msg_id = NULL, claimed_at = NULL WHERE job_id = ? AND claim_job_id = ?`,
      );
      for (const r of rows) {
        const claimId = String(r.claim_job_id);
        if (!activeJobIds.has(claimId)) {
          const res = clearStmt.run(String(r.job_id), claimId);
          released += Number(res.changes);
        }
      }
      return released;
    });
  }

  private mapWait(row: SqlRow): WaitRecord {
    return {
      job_id: String(row.job_id),
      chat_id: String(row.chat_id),
      after_msg_id: String(row.after_msg_id),
      deadline: Number(row.deadline ?? 0),
      nudged: Number(row.nudged ?? 0),
      target_user:
        row.target_user === null || row.target_user === undefined ? null : String(row.target_user),
      thread_id:
        row.thread_id === null || row.thread_id === undefined ? null : String(row.thread_id),
      sent_at: row.sent_at === null || row.sent_at === undefined ? null : Number(row.sent_at),
      claim_job_id:
        row.claim_job_id === null || row.claim_job_id === undefined ? null : String(row.claim_job_id),
      claim_reply_msg_id:
        row.claim_reply_msg_id === null || row.claim_reply_msg_id === undefined
          ? null
          : String(row.claim_reply_msg_id),
      claimed_at:
        row.claimed_at === null || row.claimed_at === undefined ? null : Number(row.claimed_at),
    };
  }

  // ==================== policies ====================

  demotePolicy(key: string, step: number = 1, now: number = Date.now()): PolicyRecord {
    this.db
      .prepare(
        `INSERT INTO policies (key, demote, created_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET demote = policies.demote + excluded.demote`,
      )
      .run(key, step, now);
    return this.getPolicy(key)!;
  }

  setPolicy(key: string, demote: number, now: number = Date.now()): PolicyRecord {
    this.db
      .prepare(
        `INSERT INTO policies (key, demote, created_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET demote = excluded.demote`,
      )
      .run(key, demote, now);
    return this.getPolicy(key)!;
  }

  deletePolicy(key: string): boolean {
    const res = this.db.prepare('DELETE FROM policies WHERE key = ?').run(key);
    return Number(res.changes) > 0;
  }

  getPolicy(key: string): PolicyRecord | null {
    const row = this.db.prepare('SELECT * FROM policies WHERE key = ?').get(key) as
      | SqlRow
      | undefined;
    if (!row) return null;
    return {
      key: String(row.key),
      demote: Number(row.demote ?? 0),
      created_at: Number(row.created_at ?? 0),
    };
  }

  listPolicies(): PolicyRecord[] {
    const rows = this.db.prepare('SELECT * FROM policies ORDER BY created_at DESC').all() as SqlRow[];
    return rows.map((row) => ({
      key: String(row.key),
      demote: Number(row.demote ?? 0),
      created_at: Number(row.created_at ?? 0),
    }));
  }

  // ==================== attention & calibration ====================

  incrementAttention(kind: string, delta: number = 1, day: string = formatDay()): number {
    this.db
      .prepare(
        `INSERT INTO attention (day, kind, n) VALUES (?, ?, ?)
         ON CONFLICT(day, kind) DO UPDATE SET n = attention.n + excluded.n`,
      )
      .run(day, kind, delta);
    return this.getAttentionCount(kind, day);
  }

  getAttentionCount(kind: string, day: string = formatDay()): number {
    const row = this.db
      .prepare('SELECT n FROM attention WHERE day = ? AND kind = ?')
      .get(day, kind) as SqlRow | undefined;
    return Number(row?.n ?? 0);
  }

  getAttentionDaySummary(day: string = formatDay()): Record<string, number> {
    const rows = this.db
      .prepare('SELECT kind, n FROM attention WHERE day = ?')
      .all(day) as SqlRow[];
    const out: Record<string, number> = {};
    for (const row of rows) {
      out[String(row.kind)] = Number(row.n ?? 0);
    }
    return out;
  }

  ensureCalibrationStart(now: number = Date.now()): number {
    const existing = this.getCursor('calibration:started_at');
    if (existing !== null) {
      const parsed = Number(existing);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    this.setCursor('calibration:started_at', String(now), now);
    return now;
  }

  recordCalibrationVote(threadKey: string, up: boolean, now: number = Date.now()): CalibrationStats {
    this.ensureCalibrationStart(now);
    this.recordMetric(threadKey, 'calibration_vote', up ? 1 : 0, now);
    this.incrementAttention(up ? 'calibration_up' : 'calibration_down', 1, formatDay(now));
    return this.getCalibrationStats(now);
  }

  getCalibrationStats(now: number = Date.now()): CalibrationStats {
    const startedAt = this.ensureCalibrationStart(now);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN v >= 1 THEN 1 ELSE 0 END), 0) AS pos
         FROM metrics WHERE k = 'calibration_vote'`,
      )
      .get() as SqlRow | undefined;
    const totalSamples = Number(row?.total ?? 0);
    const positiveSamples = Number(row?.pos ?? 0);
    const positiveRate = totalSamples > 0 ? positiveSamples / totalSamples : 0;
    const elapsedDays = Math.max(0, (now - startedAt) / 86_400_000);
    return {
      startedAt,
      elapsedDays,
      totalSamples,
      positiveSamples,
      positiveRate,
    };
  }

  // ==================== user_state ====================

  /**
   * R3-31: Tracks `can_notify` capability freshness separately AND clears `can_notify` to `false`
   * whenever a delivery heartbeat omits `can_notify`, so a legacy heartbeat NEVER refreshes a
   * stale affirmative notification capability!
   */
  setUserState(
    patch: Partial<Omit<UserStateSnapshot, 'updated_at'>>,
    at: number = Date.now(),
  ): UserStateSnapshot & { can_notify_at?: number; in_meeting_at?: number } {
    const stmt = this.db.prepare(
      `INSERT INTO user_state (k, v, at) VALUES (?, ?, ?)
       ON CONFLICT(k) DO UPDATE SET v = excluded.v, at = excluded.at`,
    );
    this.transaction(() => {
      if (patch.idle !== undefined) stmt.run('idle', String(patch.idle), at);
      if (patch.front_app !== undefined) stmt.run('front_app', String(patch.front_app), at);
      if (patch.mic_busy !== undefined) stmt.run('mic_busy', patch.mic_busy ? '1' : '0', at);
      if (patch.locked !== undefined) stmt.run('locked', patch.locked ? '1' : '0', at);
      if (patch.focus !== undefined) stmt.run('focus', String(patch.focus), at);
      if (patch.in_meeting !== undefined) {
        stmt.run('in_meeting', patch.in_meeting ? '1' : '0', at);
        stmt.run('in_meeting_at', String(at), at);
      }
      if (patch.can_notify !== undefined) {
        stmt.run('can_notify', patch.can_notify ? '1' : '0', at);
        stmt.run('can_notify_at', String(at), at);
      } else {
        // Legacy or partial heartbeat without affirmative `can_notify` clears stale capability
        stmt.run('can_notify', '0', at);
        stmt.run('can_notify_at', '0', at);
      }
      stmt.run('_updated_at', String(at), at);
    });
    return this.getUserState();
  }

  getUserState(): UserStateSnapshot & { can_notify_at?: number; in_meeting_at?: number } {
    const rows = this.db.prepare('SELECT k, v, at FROM user_state').all() as SqlRow[];
    const map = new Map<string, { v: string; at: number }>();
    let maxAt = 0;
    for (const row of rows) {
      const at = Number(row.at ?? 0);
      if (at > maxAt) maxAt = at;
      map.set(String(row.k), { v: String(row.v ?? ''), at });
    }
    const parseBool = (k: string): boolean => {
      const val = map.get(k)?.v;
      return val === '1' || val === 'true';
    };
    const canNotifyRow = map.get('can_notify');
    const canNotifyRaw = canNotifyRow?.v;
    const canNotifyAtRow = map.get('can_notify_at');
    // R4-27: If legacy DB has `can_notify` without `can_notify_at`, use ONLY the `can_notify` row's
    // OWN `at` timestamp (finite > 0) — NEVER fall back to general heartbeat `updated_at`!
    let canNotifyAt: number | undefined;
    if (canNotifyAtRow !== undefined) {
      const parsed = Number(canNotifyAtRow.v);
      canNotifyAt = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    } else if (canNotifyRow !== undefined) {
      canNotifyAt = Number.isFinite(canNotifyRow.at) && canNotifyRow.at > 0 ? canNotifyRow.at : 0;
    }
    const inMeetingRow = map.get('in_meeting');
    const inMeetingAtRow = map.get('in_meeting_at');
    // R4-19: Track `in_meeting` freshness independently; for legacy DB rows without `in_meeting_at`,
    // use ONLY the `in_meeting` row's OWN `at` timestamp — NEVER general `_updated_at`!
    let inMeetingAt: number | undefined;
    if (inMeetingAtRow !== undefined) {
      const parsed = Number(inMeetingAtRow.v);
      inMeetingAt = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    } else if (inMeetingRow !== undefined) {
      inMeetingAt = Number.isFinite(inMeetingRow.at) && inMeetingRow.at > 0 ? inMeetingRow.at : 0;
    }
    return {
      idle: Number(map.get('idle')?.v ?? 0),
      front_app: map.get('front_app')?.v ?? '',
      mic_busy: parseBool('mic_busy'),
      locked: parseBool('locked'),
      focus: map.get('focus')?.v ?? '',
      in_meeting: parseBool('in_meeting'),
      ...(canNotifyRaw !== undefined
        ? { can_notify: canNotifyRaw === '1' || canNotifyRaw === 'true' }
        : {}),
      ...(canNotifyAt !== undefined ? { can_notify_at: canNotifyAt } : {}),
      ...(inMeetingAt !== undefined ? { in_meeting_at: inMeetingAt } : {}),
      updated_at: maxAt,
    };
  }

  // ==================== metrics & style diffs ====================

  recordMetric(threadKey: string, k: string, v: number, at: number = Date.now()): void {
    this.db
      .prepare('INSERT INTO metrics (thread_key, k, v, at) VALUES (?, ?, ?, ?)')
      .run(threadKey, k, v, at);
  }

  listMetrics(filter?: {
    threadKey?: string;
    k?: string;
    since?: number;
    limit?: number;
  }): Array<{ thread_key: string; k: string; v: number; at: number }> {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.threadKey) {
      clauses.push('thread_key = ?');
      params.push(filter.threadKey);
    }
    if (filter?.k) {
      clauses.push('k = ?');
      params.push(filter.k);
    }
    if (filter?.since !== undefined) {
      clauses.push('at >= ?');
      params.push(filter.since);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = filter?.limit ?? 200;
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT thread_key, k, v, at FROM metrics ${where} ORDER BY at DESC, rowid DESC LIMIT ?`)
      .all(...params) as SqlRow[];
    return rows.map((r) => ({
      thread_key: String(r.thread_key),
      k: String(r.k),
      v: Number(r.v ?? 0),
      at: Number(r.at ?? 0),
    }));
  }

  countCodexRunsToday(now: number = Date.now()): number {
    return this.getAttentionCount('codex_run', formatDay(now));
  }

  recordCodexRun(threadKey: string = 'system', now: number = Date.now()): number {
    this.recordMetric(threadKey, 'codex_run', 1, now);
    return this.incrementAttention('codex_run', 1, formatDay(now));
  }

  recordStyleDiff(
    threadKey: string,
    originalDraft: string,
    editedDraft: string,
    senderId?: string,
    now: number = Date.now(),
  ): void {
    const extId = `style_diff:${threadKey}:${now}:${Math.random().toString(36).slice(2, 8)}`;
    this.insertEvent({
      source: 'style_diff',
      ext_id: extId,
      chat_id: threadKey,
      sender_id: senderId ?? '',
      kind: 'style_diff',
      fp: null,
      score: 0,
      channel: 'silent',
      payload: {
        thread_key: threadKey,
        sender_id: senderId,
        original_draft: originalDraft,
        edited_draft: editedDraft,
      },
      received_at: now,
    });
    const delta = Math.abs(editedDraft.length - originalDraft.length);
    this.recordMetric(threadKey, 'draft_edit_delta', delta, now);
  }

  listStyleDiffs(since: number = 0, limit: number = 50): StyleDiffEntry[] {
    return this.listEvents({ source: 'style_diff', since, limit }).map((ev) => ({
      id: ev.id ?? 0,
      thread_key: String(ev.payload.thread_key ?? ev.chat_id),
      sender_id: ev.payload.sender_id ? String(ev.payload.sender_id) : undefined,
      original_draft: String(ev.payload.original_draft ?? ''),
      edited_draft: String(ev.payload.edited_draft ?? ''),
      created_at: ev.received_at,
    }));
  }

  // ==================== meetings, alias resolution & digest_state ====================

  upsertMeeting(
    meeting: MeetingRecord & { digest_state?: MeetingDigestState },
  ): ExtendedMeetingRecord {
    const digestState: MeetingDigestState = meeting.digest_state ?? 'idle';
    const partialCapture = meeting.partial_capture ? 1 : 0;
    this.db
      .prepare(
        `INSERT INTO meetings
         (id, cal_event, started_at, ended_at, dir, whispers, chat_id, vc_meeting_id, minute_token, active_at, digest_state, partial_capture)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           cal_event = COALESCE(excluded.cal_event, meetings.cal_event),
           started_at = CASE WHEN meetings.started_at > 0 THEN meetings.started_at ELSE excluded.started_at END,
           ended_at = COALESCE(excluded.ended_at, meetings.ended_at),
           dir = CASE WHEN excluded.dir != '' THEN excluded.dir ELSE meetings.dir END,
           whispers = MAX(meetings.whispers, excluded.whispers),
           chat_id = COALESCE(excluded.chat_id, meetings.chat_id),
           vc_meeting_id = COALESCE(excluded.vc_meeting_id, meetings.vc_meeting_id),
           minute_token = COALESCE(excluded.minute_token, meetings.minute_token),
           active_at = COALESCE(excluded.active_at, meetings.active_at),
           digest_state = CASE WHEN excluded.digest_state != 'idle' THEN excluded.digest_state ELSE COALESCE(meetings.digest_state, 'idle') END,
           partial_capture = MAX(COALESCE(meetings.partial_capture, 0), excluded.partial_capture)`,
      )
      .run(
        meeting.id,
        meeting.cal_event,
        meeting.started_at,
        meeting.ended_at,
        meeting.dir,
        meeting.whispers,
        meeting.chat_id ?? null,
        meeting.vc_meeting_id ?? null,
        meeting.minute_token ?? null,
        meeting.active_at ?? null,
        digestState,
        partialCapture,
      );
    return this.getMeeting(meeting.id)!;
  }

  getMeeting(id: string): ExtendedMeetingRecord | null {
    const row = this.db.prepare('SELECT * FROM meetings WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? this.mapMeeting(row) : null;
  }

  /**
   * P1-13: Resolves a canonical meeting across persisted aliases (`id`, `cal_event`, `vc_meeting_id`, `minute_token`).
   */
  findMeetingByAlias(anyId: string): ExtendedMeetingRecord | null {
    const trimmed = anyId.trim();
    if (!trimmed) return null;
    const row = this.db
      .prepare(
        `SELECT * FROM meetings
         WHERE id = ? OR cal_event = ? OR vc_meeting_id = ? OR minute_token = ?
         ORDER BY started_at DESC LIMIT 1`,
      )
      .get(trimmed, trimmed, trimmed, trimmed) as SqlRow | undefined;
    return row ? this.mapMeeting(row) : null;
  }

  /**
   * P1-14 & R4-19: Finds an active/preloaded meeting eligible to start ear capture when `in_meeting: true` arrives.
   * Any open meeting that was ALREADY activated (`active_at IS NOT NULL AND ended_at IS NULL`) remains
   * recoverable regardless of how long ago it started (e.g. >2h long meetings), prioritized ahead of
   * not-yet-active preloaded calendar meetings inside `[now - windowAfterMs, now + windowBeforeMs]`.
   */
  findPendingMeetingForCapture(
    now: number = Date.now(),
    windowBeforeMs = 15 * 60_000,
    windowAfterMs = 2 * 3_600_000,
  ): ExtendedMeetingRecord | null {
    const rows = this.db
      .prepare(
        `SELECT * FROM meetings
         WHERE ended_at IS NULL
           AND (
             active_at IS NOT NULL
             OR (started_at >= ? AND started_at <= ?)
           )
         ORDER BY
           CASE WHEN active_at IS NOT NULL THEN 0 ELSE 1 END ASC,
           CASE WHEN active_at IS NOT NULL THEN -active_at ELSE ABS(started_at - ?) END ASC
         LIMIT 1`,
      )
      .all(now - windowAfterMs, now + windowBeforeMs, now) as SqlRow[];
    return rows[0] ? this.mapMeeting(rows[0]) : null;
  }

  /**
   * P1-14 / R2-05 / R4-18: Atomically claims digest generation under SQLite `digest_state`
   * (`idle | failed -> pending`, or `pending -> pending` when `allowReclaimPending` is explicitly set
   * after an earlier reap-timeout deferral with no active in-flight digest).
   */
  claimMeetingDigest(
    meetingId: string,
    now: number = Date.now(),
    opts?: { allowReclaimPending?: boolean },
  ): boolean {
    return this.transaction(() => {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO meetings (id, cal_event, started_at, ended_at, dir, whispers, digest_state)
           VALUES (?, NULL, ?, ?, '', 0, 'idle')`,
        )
        .run(meetingId, now, now);
      const allowedStates = opts?.allowReclaimPending
        ? `('idle', 'failed', 'pending')`
        : `('idle', 'failed')`;
      const res = this.db
        .prepare(
          `UPDATE meetings
           SET digest_state = 'pending', ended_at = COALESCE(ended_at, ?)
           WHERE id = ? AND COALESCE(digest_state, 'idle') IN ${allowedStates}`,
        )
        .run(now, meetingId);
      return Number(res.changes) === 1;
    });
  }

  setMeetingDigestState(meetingId: string, state: MeetingDigestState): void {
    this.db
      .prepare('UPDATE meetings SET digest_state = ? WHERE id = ?')
      .run(state, meetingId);
  }

  setMeetingPartialCapture(meetingId: string, partial: boolean): void {
    this.db
      .prepare('UPDATE meetings SET partial_capture = ? WHERE id = ?')
      .run(partial ? 1 : 0, meetingId);
  }

  /**
   * R3-26: Under the exclusive runtime flock lock at startup, reconciles orphaned `digest_state = 'pending'`
   * meetings against whether a persisted digest card (`meeting:<id>`) already exists!
   * - If the digest card exists -> mark `'completed'`.
   * - Otherwise -> reset to `'failed'` so meeting-end retry can cleanly generate the digest.
   */
  reconcileOrphanedPendingDigests(): { completed: string[]; resetToFailed: string[] } {
    return this.transaction(() => {
      const rows = this.db
        .prepare(`SELECT id FROM meetings WHERE digest_state = 'pending'`)
        .all() as SqlRow[];
      const completed: string[] = [];
      const resetToFailed: string[] = [];
      for (const r of rows) {
        const id = String(r.id);
        const card = this.getCard(`meeting:${id}`);
        if (card && card.type === 'ready') {
          this.setMeetingDigestState(id, 'completed');
          completed.push(id);
        } else {
          this.setMeetingDigestState(id, 'failed');
          resetToFailed.push(id);
        }
      }
      return { completed, resetToFailed };
    });
  }

  listMeetings(limit: number = 50): ExtendedMeetingRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM meetings ORDER BY started_at DESC LIMIT ?')
      .all(limit) as SqlRow[];
    return rows.map((r) => this.mapMeeting(r));
  }

  endMeeting(id: string, endedAt: number = Date.now()): ExtendedMeetingRecord | null {
    const existing = this.findMeetingByAlias(id);
    const canonicalId = existing?.id ?? id;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO meetings (id, cal_event, started_at, ended_at, dir, whispers, digest_state)
         VALUES (?, NULL, ?, ?, '', 0, 'idle')`,
      )
      .run(canonicalId, endedAt, endedAt);
    this.db
      .prepare('UPDATE meetings SET ended_at = COALESCE(ended_at, ?) WHERE id = ?')
      .run(endedAt, canonicalId);
    return this.getMeeting(canonicalId);
  }

  addWhisper(entry: Omit<WhisperEntry, 'id'>): WhisperEntry {
    return this.transaction(() => {
      const canonical = this.findMeetingByAlias(entry.meeting_id)?.id ?? entry.meeting_id;
      this.db
        .prepare(
          `INSERT OR IGNORE INTO meetings (id, cal_event, started_at, ended_at, dir, whispers, digest_state)
           VALUES (?, NULL, ?, NULL, '', 0, 'idle')`,
        )
        .run(canonical, entry.created_at);

      const normalized = { ...entry, meeting_id: canonical };
      const res = this.db
        .prepare(
          `INSERT INTO meeting_entries (meeting_id, entry_type, payload, bookmarked, created_at)
           VALUES (?, 'whisper', ?, ?, ?)`,
        )
        .run(
          canonical,
          JSON.stringify(normalized),
          normalized.bookmarked ? 1 : 0,
          normalized.created_at,
        );
      this.db
        .prepare('UPDATE meetings SET whispers = whispers + 1 WHERE id = ?')
        .run(canonical);
      return {
        ...normalized,
        id: Number(res.lastInsertRowid),
        bookmarked: Boolean(normalized.bookmarked),
      };
    });
  }

  addTranscript(entry: Omit<TranscriptEntry, 'id'>): TranscriptEntry {
    return this.transaction(() => {
      const canonical = this.findMeetingByAlias(entry.meeting_id)?.id ?? entry.meeting_id;
      this.db
        .prepare(
          `INSERT OR IGNORE INTO meetings (id, cal_event, started_at, ended_at, dir, whispers, digest_state)
           VALUES (?, NULL, ?, NULL, '', 0, 'idle')`,
        )
        .run(canonical, entry.started_at);

      const normalized = { ...entry, meeting_id: canonical };
      const res = this.db
        .prepare(
          `INSERT INTO meeting_entries (meeting_id, entry_type, payload, bookmarked, created_at)
           VALUES (?, 'transcript', ?, 0, ?)`,
        )
        .run(canonical, JSON.stringify(normalized), normalized.ended_at);
      return {
        ...normalized,
        id: Number(res.lastInsertRowid),
      };
    });
  }

  bookmarkWhisper(meetingId: string, whisperId?: number): WhisperEntry | null {
    return this.transaction(() => {
      const canonical = this.findMeetingByAlias(meetingId)?.id ?? meetingId;
      const row = (
        whisperId !== undefined
          ? this.db
              .prepare(
                `SELECT * FROM meeting_entries
                 WHERE id = ? AND meeting_id = ? AND entry_type = 'whisper'`,
              )
              .get(whisperId, canonical)
          : this.db
              .prepare(
                `SELECT * FROM meeting_entries
                 WHERE meeting_id = ? AND entry_type = 'whisper'
                 ORDER BY id DESC LIMIT 1`,
              )
              .get(canonical)
      ) as SqlRow | undefined;
      if (!row) return null;
      const id = Number(row.id);
      const parsed = safeJsonParse<WhisperEntry>(row.payload, {
        meeting_id: canonical,
        kind: 'gap',
        icon: '❓',
        text: '',
        topic: '',
        confidence: 1,
        latency_ms: 0,
        created_at: Number(row.created_at ?? 0),
      });
      const updated: WhisperEntry = { ...parsed, id, bookmarked: true };
      this.db
        .prepare('UPDATE meeting_entries SET bookmarked = 1, payload = ? WHERE id = ?')
        .run(JSON.stringify(updated), id);
      return updated;
    });
  }

  getMeetingDetails(meetingId: string): MeetingDetails {
    const meeting = this.findMeetingByAlias(meetingId) ?? this.getMeeting(meetingId);
    const canonical = meeting?.id ?? meetingId;
    const rows = this.db
      .prepare('SELECT * FROM meeting_entries WHERE meeting_id = ? ORDER BY id ASC')
      .all(canonical) as SqlRow[];
    const whispers: WhisperEntry[] = [];
    const transcripts: TranscriptEntry[] = [];
    const bookmarks: WhisperEntry[] = [];
    for (const row of rows) {
      const id = Number(row.id);
      const entryType = String(row.entry_type);
      if (entryType === 'whisper') {
        const parsed = safeJsonParse<WhisperEntry | null>(row.payload, null);
        if (parsed) {
          const item: WhisperEntry = {
            ...parsed,
            id,
            bookmarked: Number(row.bookmarked ?? 0) !== 0 || Boolean(parsed.bookmarked),
          };
          whispers.push(item);
          if (item.bookmarked) bookmarks.push(item);
        }
      } else if (entryType === 'transcript') {
        const parsed = safeJsonParse<TranscriptEntry | null>(row.payload, null);
        if (parsed) {
          transcripts.push({ ...parsed, id });
        }
      }
    }
    return { meeting, whispers, transcripts, bookmarks };
  }

  private mapMeeting(row: SqlRow): ExtendedMeetingRecord {
    const rawDigestState = String(row.digest_state ?? 'idle');
    const digestState: MeetingDigestState =
      rawDigestState === 'pending' || rawDigestState === 'completed' || rawDigestState === 'failed'
        ? rawDigestState
        : 'idle';
    return {
      id: String(row.id),
      cal_event: row.cal_event === null || row.cal_event === undefined ? null : String(row.cal_event),
      started_at: Number(row.started_at ?? 0),
      ended_at: row.ended_at === null || row.ended_at === undefined ? null : Number(row.ended_at),
      dir: String(row.dir ?? ''),
      whispers: Number(row.whispers ?? 0),
      chat_id: row.chat_id === null || row.chat_id === undefined ? null : String(row.chat_id),
      vc_meeting_id:
        row.vc_meeting_id === null || row.vc_meeting_id === undefined ? null : String(row.vc_meeting_id),
      minute_token:
        row.minute_token === null || row.minute_token === undefined ? null : String(row.minute_token),
      active_at: row.active_at === null || row.active_at === undefined ? null : Number(row.active_at),
      digest_state: digestState,
      partial_capture: Number(row.partial_capture ?? 0) !== 0,
    };
  }
}
