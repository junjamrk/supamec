import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { TriggersConfigSchema, loadTriggersConfig } from './config.js';
import { Gate } from './gate.js';
import { parseSocAlertMessage } from './sensors/feishu.js';
import type {
  AttentionState,
  AutonomyDirection,
  AutonomyRule,
  AutopilotMode,
  Card,
  CardButton,
  CardChannel,
  CardDetail,
  CardState,
  CardType,
  ChannelRingMessage,
  DecisionVia,
  DelegationMode,
  DelegationRule,
  DelegationRuleInput,
  EventRecord,
  ExecutionOp,
  FingerprintRecord,
  GlobalPauseState,
  GrantKind,
  GrantRecord,
  JobRecord,
  JobScenario,
  JobState,
  KnowledgeAnchor,
  KnowledgeCategory,
  KnowledgeFact,
  KnowledgeOriginMode,
  KnowledgeScope,
  KnowledgeSource,
  KnowledgeSourceKind,
  KnowledgeTrustTier,
  LedgerOutcome,
  LedgerRecord,
  LiveWatcher,
  LiveWatcherAction,
  LiveWatcherOrigin,
  LiveWatcherSourceKind,
  LiveWatcherStage,
  LiveWatcherStatus,
  Matter,
  MatterCategory,
  MatterChainNode,
  MatterEvidence,
  MatterKind,
  MatterPlanStep,
  MatterScopeChip,
  MatterStatus,
  MeetingRecord,
  PageIndexNode,
  PlatformConnector,
  PlatformConnectorKind,
  PolicyRecord,
  RadarSignal,
  RadarSignalDecision,
  RadarStats,
  SessionKind,
  SessionMessage,
  SessionMessageRichMeta,
  SessionMessageRole,
  SessionSummary,
  TraceEvent,
  TraceEventKind,
  TranscriptEntry,
  TriggersConfig,
  TwinChatMessage,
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

      CREATE TABLE IF NOT EXISTS sessions (
        session_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        subkind TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        subtitle TEXT,
        avatar_text TEXT,
        pinned_rank INT NOT NULL DEFAULT 0,
        attention_state TEXT NOT NULL DEFAULT 'watching',
        delegation_mode TEXT NOT NULL DEFAULT 'approve',
        unread_count INT NOT NULL DEFAULT 0,
        open_matter_count INT NOT NULL DEFAULT 0,
        countdown_ends_at INT,
        last_message_preview TEXT NOT NULL DEFAULT '',
        last_message_sender TEXT,
        last_activity_at INT NOT NULL DEFAULT 0,
        external_url TEXT,
        metadata TEXT NOT NULL DEFAULT '{}',
        updated_at INT NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS session_messages (
        id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        ext_id TEXT NOT NULL,
        role TEXT NOT NULL,
        sender_id TEXT,
        sender_name TEXT,
        reply_to_ext_id TEXT,
        content TEXT NOT NULL,
        rich_meta TEXT NOT NULL DEFAULT '{}',
        created_at INT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS matters (
        id TEXT PRIMARY KEY,
        origin_session_key TEXT NOT NULL,
        origin_title TEXT NOT NULL DEFAULT '',
        anchor_msg_id TEXT,
        sender_id TEXT,
        sender_name TEXT,
        is_vip INT NOT NULL DEFAULT 0,
        kind TEXT NOT NULL DEFAULT 'reply',
        category TEXT NOT NULL DEFAULT 'fact',
        priority TEXT NOT NULL DEFAULT 'briefing',
        status TEXT NOT NULL DEFAULT 'pending_approval',
        delegation_tier_applied TEXT NOT NULL DEFAULT 'approve',
        redline_reasons TEXT NOT NULL DEFAULT '[]',
        countdown_ends_at INT,
        title TEXT NOT NULL DEFAULT '',
        judgment TEXT NOT NULL DEFAULT '',
        confidence REAL NOT NULL DEFAULT 0.75,
        draft_text TEXT NOT NULL DEFAULT '',
        original_draft_text TEXT NOT NULL DEFAULT '',
        evidence TEXT NOT NULL DEFAULT '[]',
        chain TEXT NOT NULL DEFAULT '[]',
        scope_dynamic_chips TEXT NOT NULL DEFAULT '[]',
        ops TEXT NOT NULL DEFAULT '[]',
        payload_sha TEXT NOT NULL DEFAULT '',
        ledger_id TEXT,
        can_undo INT NOT NULL DEFAULT 0,
        seen_in_origin_at INT,
        seen_in_chief_at INT,
        resolved_via TEXT,
        turn_id TEXT,
        feishu_msg_id TEXT,
        updated_at INT NOT NULL,
        created_at INT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS delegation_rules (
        id TEXT PRIMARY KEY,
        scope_type TEXT NOT NULL,
        scope_target TEXT NOT NULL,
        category TEXT,
        mode TEXT NOT NULL DEFAULT 'approve',
        delay_seconds INT NOT NULL DEFAULT 60,
        label TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        enabled INT NOT NULL DEFAULT 1,
        created_at INT NOT NULL,
        updated_at INT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS trace_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        turn_id TEXT NOT NULL,
        session_key TEXT NOT NULL,
        matter_id TEXT,
        seq INT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT,
        content TEXT,
        tool_name TEXT,
        command TEXT,
        exit_code INT,
        duration_ms INT,
        confidence REAL,
        created_at INT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS channel_ring_buffer (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel_key TEXT NOT NULL,
        ext_id TEXT NOT NULL,
        sender_id TEXT,
        sender_name TEXT,
        sender_type TEXT,
        content TEXT NOT NULL,
        is_self INT NOT NULL DEFAULT 0,
        is_at_me INT NOT NULL DEFAULT 0,
        reply_to_ext_id TEXT,
        metadata TEXT NOT NULL DEFAULT '{}',
        created_at INT NOT NULL,
        UNIQUE(channel_key, ext_id)
      );

      CREATE TABLE IF NOT EXISTS platform_connectors (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        enabled INT NOT NULL DEFAULT 0,
        config TEXT NOT NULL DEFAULT '{}',
        cursor_value TEXT NOT NULL DEFAULT '',
        base_interval_s INT NOT NULL DEFAULT 60,
        current_interval_s INT NOT NULL DEFAULT 60,
        consecutive_empty INT NOT NULL DEFAULT 0,
        last_polled_at INT,
        last_hit_at INT,
        next_poll_at INT NOT NULL DEFAULT 0,
        last_error TEXT,
        route_session_key TEXT NOT NULL DEFAULT 'chief',
        created_at INT NOT NULL,
        updated_at INT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS live_watchers (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        origin TEXT NOT NULL DEFAULT 'user_explicit',
        source_kind TEXT NOT NULL DEFAULT 'any',
        target_chat_id TEXT,
        target_sender_id TEXT,
        target_sender_name TEXT,
        match_keywords TEXT NOT NULL DEFAULT '[]',
        condition_desc TEXT NOT NULL DEFAULT '',
        on_match_action TEXT NOT NULL DEFAULT 'notify',
        action_prompt TEXT,
        route_session_key TEXT NOT NULL DEFAULT 'chief',
        status TEXT NOT NULL DEFAULT 'active',
        deadline_at INT,
        triggered_at INT,
        trigger_summary TEXT,
        created_at INT NOT NULL,
        updated_at INT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS autonomy_rules (
        id TEXT PRIMARY KEY,
        direction TEXT NOT NULL,
        scope_hint TEXT NOT NULL,
        target_chat_id TEXT,
        target_sender_id TEXT,
        target_sender_name TEXT,
        category TEXT,
        keywords TEXT NOT NULL DEFAULT '[]',
        description TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'a2ui_click',
        enabled INT NOT NULL DEFAULT 1,
        created_at INT NOT NULL,
        updated_at INT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS knowledge_sources (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        origin_input TEXT NOT NULL,
        origin_url TEXT,
        local_path TEXT,
        summary TEXT NOT NULL DEFAULT '',
        tags TEXT NOT NULL DEFAULT '[]',
        wiki_links TEXT NOT NULL DEFAULT '[]',
        source_file_path TEXT NOT NULL DEFAULT '',
        tree_file_path TEXT NOT NULL DEFAULT '',
        wiki_file_path TEXT NOT NULL DEFAULT '',
        node_count INT NOT NULL DEFAULT 0,
        ingested_via TEXT NOT NULL DEFAULT 'deterministic_parser',
        created_at INT NOT NULL,
        updated_at INT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS knowledge_nodes (
        node_id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        parent_node_id TEXT,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        anchor TEXT NOT NULL DEFAULT '{}',
        keywords TEXT NOT NULL DEFAULT '[]',
        order_index INT NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS knowledge_facts (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        fact_key TEXT NOT NULL,
        fact_text TEXT NOT NULL,
        valid_from INT NOT NULL,
        expired_at INT,
        superseded_by TEXT,
        trust_tier TEXT NOT NULL DEFAULT 'operator_curated',
        created_at INT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS knowledge_links (
        from_source_id TEXT NOT NULL,
        to_slug TEXT NOT NULL,
        link_type TEXT NOT NULL DEFAULT 'wikilink',
        weight REAL NOT NULL DEFAULT 1.0,
        created_at INT NOT NULL,
        PRIMARY KEY (from_source_id, to_slug, link_type)
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_nodes_fts USING fts5(
        node_id UNINDEXED,
        source_id UNINDEXED,
        title,
        summary,
        keywords,
        anchor_path,
        tokenize='unicode61'
      );

      CREATE TABLE IF NOT EXISTS radar_signals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_kind TEXT NOT NULL,
        channel_key TEXT,
        chat_id TEXT,
        channel_title TEXT NOT NULL,
        sender_name TEXT,
        preview TEXT NOT NULL DEFAULT '',
        decision TEXT NOT NULL,
        reason_code TEXT NOT NULL DEFAULT '',
        reason_human TEXT NOT NULL DEFAULT '',
        related_session_key TEXT,
        related_watcher_id TEXT,
        related_matter_id TEXT,
        related_source_id TEXT,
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
    this.ensureColumn('matters', 'sender_id', 'TEXT');
    this.ensureColumn('matters', 'sender_name', 'TEXT');
    this.ensureColumn('matters', 'is_vip', 'INT NOT NULL DEFAULT 0');
    this.ensureColumn('delegation_rules', 'note', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('fingerprints', 'max_recovered_at', 'INT DEFAULT 0');
    this.ensureColumn('fingerprints', 'episode_event_floor_id', 'INT DEFAULT 0');
    this.ensureColumn('matters', 'feishu_msg_id', 'TEXT');
    this.ensureColumn('sessions', 'hidden', 'INT NOT NULL DEFAULT 0');
    this.ensureColumn('live_watchers', 'stage', "TEXT NOT NULL DEFAULT 'waiting'");
    this.ensureColumn('live_watchers', 'progress_note', 'TEXT');
    this.ensureColumn('live_watchers', 'matter_id', 'TEXT');
    this.ensureColumn('knowledge_sources', 'origin_mode', "TEXT NOT NULL DEFAULT 'manual'");
    this.ensureColumn('knowledge_sources', 'category', "TEXT NOT NULL DEFAULT 'doc'");
    this.ensureColumn('knowledge_sources', 'citation_count', 'INT NOT NULL DEFAULT 0');
    this.ensureColumn('knowledge_sources', 'last_cited_at', 'INT');
    this.ensureColumn('knowledge_sources', 'content_hash', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('knowledge_sources', 'scope', "TEXT NOT NULL DEFAULT 'work'");
    this.ensureColumn('knowledge_sources', 'trust_tier', "TEXT NOT NULL DEFAULT 'operator_curated'");
    this.ensureColumn('matters', 'follow_up_plan', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('matters', 'excluded_memory_ids', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('matters', 'recommended_action', "TEXT NOT NULL DEFAULT 'reply'");
    this.ensureColumn('matters', 'investigation_goal', 'TEXT');
    this.ensureColumn('matters', 'investigation_repos', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('matters', 'investigation_report', 'TEXT');
    this.ensureColumn('matters', 'is_task', 'INT NOT NULL DEFAULT 0');
    this.ensureColumn('matters', 'task_stage', 'TEXT');
    this.ensureColumn('matters', 'task_steps', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('matters', 'task_unread_count', 'INT NOT NULL DEFAULT 0');
    this.ensureColumn('matters', 'external_task_id', 'TEXT');
    this.ensureColumn('matters', 'external_task_url', 'TEXT');
    this.ensureColumn('matters', 'autopilot_mode', 'TEXT');
    this.ensureColumn('matters', 'autopilot_blocker', 'TEXT');
    this.ensureColumn('matters', 'autopilot_timeline', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('matters', 'ppe_env', 'TEXT');
    this.ensureColumn('radar_signals', 'ext_msg_id', 'TEXT');

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_cards_state_channel ON cards(state, channel, updated_at);
      CREATE INDEX IF NOT EXISTS idx_jobs_state_scenario ON jobs(state, scenario);
      CREATE INDEX IF NOT EXISTS idx_ledger_thread ON ledger(thread_key, decided_at);
      CREATE INDEX IF NOT EXISTS idx_ledger_revision ON ledger(thread_key, payload_sha, record_kind, claim_status);
      CREATE INDEX IF NOT EXISTS idx_metrics_k ON metrics(k, at);
      CREATE INDEX IF NOT EXISTS idx_meeting_entries_meeting ON meeting_entries(meeting_id, entry_type, id);
      CREATE INDEX IF NOT EXISTS idx_sessions_order ON sessions(pinned_rank DESC, last_activity_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_kind ON sessions(kind, attention_state, last_activity_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_session_messages_ext ON session_messages(session_key, ext_id);
      CREATE INDEX IF NOT EXISTS idx_session_messages_time ON session_messages(session_key, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_matters_origin_status ON matters(origin_session_key, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_matters_status_countdown ON matters(status, countdown_ends_at);
      CREATE INDEX IF NOT EXISTS idx_matters_ledger ON matters(ledger_id);
      CREATE INDEX IF NOT EXISTS idx_delegation_scope ON delegation_rules(scope_type, scope_target, enabled);
      CREATE INDEX IF NOT EXISTS idx_trace_events_turn ON trace_events(turn_id, seq ASC);
      CREATE INDEX IF NOT EXISTS idx_trace_events_session ON trace_events(session_key, id DESC);
      CREATE INDEX IF NOT EXISTS idx_ring_channel_time ON channel_ring_buffer(channel_key, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_connectors_enabled_next ON platform_connectors(enabled, next_poll_at ASC);
      CREATE INDEX IF NOT EXISTS idx_live_watchers_status ON live_watchers(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_autonomy_rules_enabled ON autonomy_rules(enabled, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_knowledge_nodes_source ON knowledge_nodes(source_id, order_index ASC);
      CREATE INDEX IF NOT EXISTS idx_knowledge_facts_source ON knowledge_facts(source_id, expired_at, valid_from DESC);
      CREATE INDEX IF NOT EXISTS idx_knowledge_links_to ON knowledge_links(to_slug);
      CREATE INDEX IF NOT EXISTS idx_radar_signals_time ON radar_signals(created_at DESC, id DESC);
    `);

    // Backfill FTS5 index once on upgraded databases that already have knowledge_nodes
    try {
      const ftsCountRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM knowledge_nodes_fts').get() as SqlRow | undefined;
      const nodeCountRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM knowledge_nodes').get() as SqlRow | undefined;
      if (Number(ftsCountRow?.cnt ?? 0) === 0 && Number(nodeCountRow?.cnt ?? 0) > 0) {
        const existingNodes = this.db.prepare('SELECT node_id, source_id, title, summary, keywords, anchor FROM knowledge_nodes').all() as SqlRow[];
        const insFts = this.db.prepare(
          'INSERT INTO knowledge_nodes_fts (node_id, source_id, title, summary, keywords, anchor_path) VALUES (?, ?, ?, ?, ?, ?)',
        );
        for (const r of existingNodes) {
          const anchor = safeJsonParse<KnowledgeAnchor>(r.anchor, {});
          const kws = safeJsonParse<string[]>(r.keywords, []).join(' ');
          insFts.run(
            String(r.node_id),
            String(r.source_id),
            String(r.title ?? ''),
            String(r.summary ?? ''),
            kws,
            `${anchor.file_path ?? ''} ${anchor.section ?? ''}`.trim(),
          );
        }
      }
    } catch {
      // Non-fatal if FTS5 backfill skipped
    }

    // Always seed pinned #1 `chief` ("🏠 主分身") session on initialization
    const initTs = Date.now();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO sessions (
          session_key, kind, subkind, title, subtitle, avatar_text, pinned_rank, hidden,
          attention_state, delegation_mode, unread_count, open_matter_count,
          countdown_ends_at, last_message_preview, last_message_sender,
          last_activity_at, external_url, metadata, updated_at
        ) VALUES (
          'chief', 'chief', 'chief', '🏠 主分身', 'SuperAgent 总控 · 自动代办汇报 · 盯盘雷达 · 记忆与全局指令', '🏠', 1000, 0,
          'watching', 'approve', 0, 0,
          NULL, '随时待命：汇报自动办完事项、待拍板建议或接收新交办', '主分身',
          ?, NULL, '{}', ?
        )`,
      )
      .run(initTs, initTs);
    // Upgrade legacy 2.0 chief title seamlessly to 3.0 "🏠 主分身"
    this.db
      .prepare(
        `UPDATE sessions
         SET title = '🏠 主分身',
             subtitle = 'SuperAgent 总控 · 自动代办汇报 · 盯盘雷达 · 记忆与全局指令'
         WHERE session_key = 'chief' AND title = '🏠 幕僚长'`,
      )
      .run();

    // Seed built-in declarative platform connectors (feishu_im active by default; others opt-in via UI or chat)
    const seedConnector = this.db.prepare(
      `INSERT OR IGNORE INTO platform_connectors (
         id, kind, name, enabled, config, cursor_value, base_interval_s, current_interval_s,
         consecutive_empty, last_polled_at, last_hit_at, next_poll_at, last_error,
         route_session_key, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, '', ?, ?, 0, NULL, NULL, 0, NULL, 'chief', ?, ?)`,
    );
    seedConnector.run('conn_feishu_im', 'feishu_im', '飞书消息感官（隐身后台）', 1, '{}', 20, 20, initTs, initTs);
    seedConnector.run(
      'conn_meego_mine',
      'meego_mine',
      'Meego 我的待办与缺陷',
      0,
      JSON.stringify({ command: 'bytedcli --no-auto-upgrade meego todo list -j' }),
      120,
      120,
      initTs,
      initTs,
    );
    seedConnector.run(
      'conn_codebase_mrs',
      'codebase_mrs',
      'Codebase 待我关注的 MR',
      0,
      JSON.stringify({ command: 'bytedcli --no-auto-upgrade codebase mr list --attention @me --state open -j' }),
      180,
      180,
      initTs,
      initTs,
    );
    seedConnector.run(
      'conn_bits_mrs',
      'bits_mrs',
      'BITS 我的 MR 流水线',
      0,
      JSON.stringify({ command: 'bytedcli --no-auto-upgrade bits mr mine -j' }),
      180,
      180,
      initTs,
      initTs,
    );
    seedConnector.run(
      'conn_lark_oncall',
      'lark_oncall',
      'Oncall 值班工单',
      0,
      JSON.stringify({ command: 'bytedcli --no-auto-upgrade lark-oncall ticket list -j' }),
      120,
      120,
      initTs,
      initTs,
    );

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

  appendTwinMessage(msg: TwinChatMessage): TwinChatMessage {
    const extId = `twin:msg:${msg.id}`;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO events (source, ext_id, chat_id, sender_id, kind, fp, score, channel, payload, received_at)
         VALUES (?, ?, ?, ?, ?, NULL, 0, 'silent', ?, ?)`,
      )
      .run(
        'twin.chat',
        extId,
        msg.session_key,
        msg.role,
        msg.via,
        JSON.stringify(msg),
        msg.created_at,
      );
    return msg;
  }

  listTwinMessages(sessionKey = 'twin:chief', limit = 100): TwinChatMessage[] {
    const rows = this.db
      .prepare(
        `SELECT payload FROM events
         WHERE source = 'twin.chat' AND chat_id = ?
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(sessionKey, Math.max(1, Math.min(500, limit))) as SqlRow[];
    const parsed: TwinChatMessage[] = [];
    for (let i = rows.length - 1; i >= 0; i--) {
      const item = safeJsonParse<TwinChatMessage | null>(rows[i]?.payload, null);
      if (item && typeof item.id === 'string' && typeof item.content === 'string') {
        parsed.push(item);
      }
    }
    return parsed;
  }

  clearTwinSession(sessionKey = 'twin:chief'): void {
    this.transaction(() => {
      this.db
        .prepare(`DELETE FROM events WHERE source = 'twin.chat' AND chat_id = ?`)
        .run(sessionKey);
      this.setCursor(`twin:codex_thread:${sessionKey}`, '', Date.now());
    });
  }

  listActiveJobs(limit = 20): JobRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM jobs
         WHERE state IN ('queued', 'running', 'awaiting_decision', 'waiting_reply')
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(Math.max(1, Math.min(100, limit))) as SqlRow[];
    return rows.map((r) => ({
      id: String(r.id),
      scenario: String(r.scenario) as JobScenario,
      fp: r.fp === null || r.fp === undefined ? null : String(r.fp),
      thread_key: String(r.thread_key),
      service: r.service === null || r.service === undefined ? null : String(r.service),
      worktree: r.worktree === null || r.worktree === undefined ? null : String(r.worktree),
      state: String(r.state) as JobState,
      round: Number(r.round ?? 0),
      codex_thread:
        r.codex_thread === null || r.codex_thread === undefined ? null : String(r.codex_thread),
      heartbeat_at: Number(r.heartbeat_at ?? 0),
      result: safeJsonParse<Record<string, unknown> | null>(r.result, null),
      created_at: Number(r.created_at ?? 0),
    }));
  }

  listRecentJobs(sinceTs: number, limit = 20): JobRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM jobs
         WHERE heartbeat_at > ?
         ORDER BY heartbeat_at DESC
         LIMIT ?`,
      )
      .all(sinceTs, Math.max(1, Math.min(100, limit))) as SqlRow[];
    return rows.map((r) => ({
      id: String(r.id),
      scenario: String(r.scenario) as JobScenario,
      fp: r.fp === null || r.fp === undefined ? null : String(r.fp),
      thread_key: String(r.thread_key),
      service: r.service === null || r.service === undefined ? null : String(r.service),
      worktree: r.worktree === null || r.worktree === undefined ? null : String(r.worktree),
      state: String(r.state) as JobState,
      round: Number(r.round ?? 0),
      codex_thread:
        r.codex_thread === null || r.codex_thread === undefined ? null : String(r.codex_thread),
      heartbeat_at: Number(r.heartbeat_at ?? 0),
      result: safeJsonParse<Record<string, unknown> | null>(r.result, null),
      created_at: Number(r.created_at ?? 0),
    }));
  }

  // ─── Ghost Lark 2.0: Unified Sessions, Messages, Matters, Delegation & Traces ───

  private mapSession(row: SqlRow): SessionSummary {
    return {
      session_key: String(row.session_key),
      kind: String(row.kind) as SessionKind,
      subkind: String(row.subkind ?? ''),
      title: String(row.title ?? row.session_key),
      subtitle: row.subtitle === null || row.subtitle === undefined ? undefined : String(row.subtitle),
      avatar_text:
        row.avatar_text === null || row.avatar_text === undefined ? undefined : String(row.avatar_text),
      pinned_rank: Number(row.pinned_rank ?? 0),
      hidden: Number(row.hidden ?? 0) !== 0,
      attention_state: String(row.attention_state ?? 'watching') as AttentionState,
      delegation_mode: String(row.delegation_mode ?? 'approve') as DelegationMode,
      unread_count: Number(row.unread_count ?? 0),
      open_matter_count: Number(row.open_matter_count ?? 0),
      countdown_ends_at:
        row.countdown_ends_at === null || row.countdown_ends_at === undefined
          ? null
          : Number(row.countdown_ends_at),
      last_message_preview: String(row.last_message_preview ?? ''),
      last_message_sender:
        row.last_message_sender === null || row.last_message_sender === undefined
          ? undefined
          : String(row.last_message_sender),
      last_activity_at: Number(row.last_activity_at ?? 0),
      external_url:
        row.external_url === null || row.external_url === undefined ? null : String(row.external_url),
      metadata: safeJsonParse<Record<string, unknown>>(row.metadata, {}),
    };
  }

  upsertSession(
    input: Partial<SessionSummary> & { session_key: string; kind?: SessionKind; title?: string },
    ts: number = Date.now(),
  ): SessionSummary {
    return this.transaction(() => {
      const existing = this.getSession(input.session_key);
      const isChief = input.session_key === 'chief';
      const kind: SessionKind = isChief
        ? 'chief'
        : input.kind ?? existing?.kind ?? (input.session_key.startsWith('topic:')
            ? 'topic'
            : input.session_key.startsWith('meeting:')
              ? 'meeting'
              : input.session_key.startsWith('codex:')
                ? 'codex'
                : 'lark');
      const subkind = isChief
        ? 'chief'
        : (input.subkind ?? existing?.subkind ?? (kind === 'lark' ? 'p2p' : kind));
      const title = isChief ? '🏠 主分身' : (input.title ?? existing?.title ?? input.session_key);
      const subtitle = input.subtitle !== undefined ? input.subtitle : existing?.subtitle;
      const avatarText =
        input.avatar_text !== undefined
          ? input.avatar_text
          : existing?.avatar_text ?? (isChief ? '🏠' : kind === 'topic' ? '📂' : title.slice(0, 2));
      const pinnedRank = isChief ? 1000 : (input.pinned_rank ?? existing?.pinned_rank ?? 0);
      const hidden = isChief
        ? 0
        : input.hidden !== undefined
          ? (input.hidden ? 1 : 0)
          : (existing?.hidden ? 1 : 0);
      const attentionState: AttentionState =
        input.attention_state ?? existing?.attention_state ?? (pinnedRank < 0 ? 'muted' : 'watching');
      const delegationMode: DelegationMode =
        input.delegation_mode ?? existing?.delegation_mode ?? 'approve';
      const unreadCount = input.unread_count ?? existing?.unread_count ?? 0;
      const openMatterCount = input.open_matter_count ?? existing?.open_matter_count ?? 0;
      const countdownEndsAt =
        input.countdown_ends_at !== undefined
          ? input.countdown_ends_at
          : (existing?.countdown_ends_at ?? null);
      const lastPreview = input.last_message_preview ?? existing?.last_message_preview ?? '';
      const lastSender =
        input.last_message_sender !== undefined ? input.last_message_sender : existing?.last_message_sender;
      const lastActivityAt =
        input.last_activity_at !== undefined
          ? Math.max(input.last_activity_at, existing?.last_activity_at ?? 0)
          : (existing?.last_activity_at ?? ts);
      const externalUrl =
        input.external_url !== undefined ? input.external_url : (existing?.external_url ?? null);
      const mergedMetadata = {
        ...(existing?.metadata ?? {}),
        ...(input.metadata ?? {}),
      };

      this.db
        .prepare(
          `INSERT INTO sessions (
             session_key, kind, subkind, title, subtitle, avatar_text, pinned_rank, hidden,
             attention_state, delegation_mode, unread_count, open_matter_count,
             countdown_ends_at, last_message_preview, last_message_sender,
             last_activity_at, external_url, metadata, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(session_key) DO UPDATE SET
             kind = excluded.kind,
             subkind = excluded.subkind,
             title = excluded.title,
             subtitle = excluded.subtitle,
             avatar_text = excluded.avatar_text,
             pinned_rank = excluded.pinned_rank,
             hidden = excluded.hidden,
             attention_state = excluded.attention_state,
             delegation_mode = excluded.delegation_mode,
             unread_count = excluded.unread_count,
             open_matter_count = excluded.open_matter_count,
             countdown_ends_at = excluded.countdown_ends_at,
             last_message_preview = excluded.last_message_preview,
             last_message_sender = excluded.last_message_sender,
             last_activity_at = excluded.last_activity_at,
             external_url = excluded.external_url,
             metadata = excluded.metadata,
             updated_at = excluded.updated_at`,
        )
        .run(
          input.session_key,
          kind,
          subkind,
          title,
          subtitle ?? null,
          avatarText ?? null,
          pinnedRank,
          hidden,
          attentionState,
          delegationMode,
          unreadCount,
          openMatterCount,
          countdownEndsAt ?? null,
          lastPreview,
          lastSender ?? null,
          lastActivityAt,
          externalUrl ?? null,
          JSON.stringify(mergedMetadata),
          ts,
        );

      return this.getSession(input.session_key)!;
    });
  }

  getSession(sessionKey: string): SessionSummary | null {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE session_key = ?')
      .get(sessionKey) as SqlRow | undefined;
    return row ? this.mapSession(row) : null;
  }

  listSessions(
    opts: {
      filter?: 'all' | SessionKind;
      agentOnly?: boolean;
      includeHidden?: boolean;
      limit?: number;
    } = {},
  ): SessionSummary[] {
    const limit = Math.max(1, Math.min(500, opts.limit ?? 200));
    const filter = opts.filter && opts.filter !== 'all' ? opts.filter : null;
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter) {
      clauses.push('kind = ?');
      params.push(filter);
    } else if (opts.agentOnly) {
      clauses.push("kind IN ('chief', 'topic', 'meeting', 'codex')");
    }
    if (!opts.includeHidden) {
      clauses.push('COALESCE(hidden, 0) = 0');
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM sessions ${where} ORDER BY pinned_rank DESC, last_activity_at DESC LIMIT ?`)
      .all(...params) as SqlRow[];

    const attentionOrder: Record<AttentionState, number> = {
      needs_you: 0,
      auto_scheduled: 1,
      investigating: 2,
      ghost_draft: 3,
      auto_handled: 4,
      watching: 5,
      muted: 6,
    };

    const sessions = rows.map((r) => this.mapSession(r));
    sessions.sort((a, b) => {
      if (a.session_key === 'chief') return -1;
      if (b.session_key === 'chief') return 1;
      const aMuted = a.attention_state === 'muted' ? 1 : 0;
      const bMuted = b.attention_state === 'muted' ? 1 : 0;
      if (aMuted !== bMuted) return aMuted - bMuted;
      const attDiff = (attentionOrder[a.attention_state] ?? 5) - (attentionOrder[b.attention_state] ?? 5);
      if (attDiff !== 0) return attDiff;
      if (a.pinned_rank !== b.pinned_rank) return b.pinned_rank - a.pinned_rank;
      return b.last_activity_at - a.last_activity_at;
    });
    return sessions;
  }

  deleteLocalCodexSessions(): number {
    return this.transaction(() => {
      const rows = this.db
        .prepare("SELECT session_key FROM sessions WHERE kind = 'codex' AND subkind = 'local_codex'")
        .all() as Array<{ session_key: string }>;
      if (rows.length === 0) return 0;
      const delMsgs = this.db.prepare('DELETE FROM session_messages WHERE session_key = ?');
      const delSess = this.db.prepare('DELETE FROM sessions WHERE session_key = ?');
      for (const row of rows) {
        delMsgs.run(row.session_key);
        delSess.run(row.session_key);
      }
      return rows.length;
    });
  }

  markSessionRead(
    sessionKey: string,
    ts: number = Date.now(),
  ): { session: SessionSummary | null; markedMatters: Matter[] } {
    return this.transaction(() => {
      const existing = this.getSession(sessionKey);
      if (!existing) return { session: null, markedMatters: [] };
      this.db
        .prepare('UPDATE sessions SET unread_count = 0, updated_at = ? WHERE session_key = ?')
        .run(ts, sessionKey);
      const markedMatters =
        sessionKey === 'chief' ? [] : this.markMattersSeenInOrigin(sessionKey, ts);
      return {
        session: this.getSession(sessionKey),
        markedMatters,
      };
    });
  }

  recomputeSessionStats(sessionKey: string, ts: number = Date.now()): SessionSummary | null {
    return this.transaction(() => {
      const sess = this.getSession(sessionKey);
      if (!sess) return null;

      if (sessionKey === 'chief') {
        const openAll = this.listOpenMatters(500);
        const needsCount = openAll.filter(
          (m) => m.status === 'pending_approval' || m.status === 'intercepted',
        ).length;
        const delayed = openAll
          .filter((m) => m.status === 'delayed_countdown' && typeof m.countdown_ends_at === 'number')
          .sort((a, b) => (a.countdown_ends_at ?? 0) - (b.countdown_ends_at ?? 0));
        const investigating = openAll.some((m) => m.status === 'investigating');
        const nextAttention: AttentionState =
          needsCount > 0
            ? 'needs_you'
            : delayed.length > 0
              ? 'auto_scheduled'
              : investigating
                ? 'investigating'
                : 'watching';
        return this.upsertSession(
          {
            session_key: 'chief',
            attention_state: nextAttention,
            open_matter_count: openAll.length,
            countdown_ends_at: delayed[0]?.countdown_ends_at ?? null,
          },
          ts,
        );
      }

      const matters = this.listMatters({ sessionKey, limit: 100 });
      const openMatters = matters.filter((m) =>
        ['investigating', 'pending_approval', 'delayed_countdown', 'executing', 'intercepted'].includes(
          m.status,
        ),
      );
      const hasNeedsYou = openMatters.some(
        (m) => m.status === 'pending_approval' || m.status === 'intercepted',
      );
      const delayed = openMatters
        .filter((m) => m.status === 'delayed_countdown' && typeof m.countdown_ends_at === 'number')
        .sort((a, b) => (a.countdown_ends_at ?? 0) - (b.countdown_ends_at ?? 0));
      const hasInvestigating = openMatters.some(
        (m) => m.status === 'investigating' || m.status === 'executing',
      );
      const hasRecentAutoHandled =
        openMatters.length === 0 &&
        matters.some((m) => m.status === 'sent' && ts - m.updated_at <= 6 * 3_600_000);
      const isMutedBase = sess.pinned_rank < 0 || sess.metadata?.muted === true;

      let nextAttention: AttentionState;
      if (hasNeedsYou) nextAttention = 'needs_you';
      else if (delayed.length > 0) nextAttention = 'auto_scheduled';
      else if (hasInvestigating) nextAttention = 'investigating';
      else if (hasRecentAutoHandled) nextAttention = 'auto_handled';
      else if (isMutedBase) nextAttention = 'muted';
      else nextAttention = 'watching';

      return this.upsertSession(
        {
          session_key: sessionKey,
          attention_state: nextAttention,
          open_matter_count: openMatters.length,
          countdown_ends_at: delayed[0]?.countdown_ends_at ?? null,
        },
        ts,
      );
    });
  }

  private mapSessionMessage(row: SqlRow): SessionMessage {
    return {
      id: String(row.id),
      session_key: String(row.session_key),
      ext_id: String(row.ext_id),
      role: String(row.role) as SessionMessageRole,
      sender_id: row.sender_id === null || row.sender_id === undefined ? undefined : String(row.sender_id),
      sender_name:
        row.sender_name === null || row.sender_name === undefined ? undefined : String(row.sender_name),
      reply_to_ext_id:
        row.reply_to_ext_id === null || row.reply_to_ext_id === undefined
          ? null
          : String(row.reply_to_ext_id),
      content: String(row.content ?? ''),
      rich_meta: safeJsonParse<SessionMessageRichMeta>(row.rich_meta, {}),
      created_at: Number(row.created_at ?? 0),
    };
  }

  upsertSessionMessage(
    input: Omit<SessionMessage, 'id' | 'rich_meta'> & {
      id?: string;
      rich_meta?: SessionMessageRichMeta;
    },
  ): { message: SessionMessage; created: boolean } {
    return this.transaction(() => {
      const existing = this.findSessionMessageByExtId(input.session_key, input.ext_id);
      const id = existing?.id ?? input.id ?? `smsg_${randomUUID().slice(0, 12)}`;
      const mergedRichMeta: SessionMessageRichMeta = {
        ...(existing?.rich_meta ?? {}),
        ...(input.rich_meta ?? {}),
      };
      if (existing) {
        this.db
          .prepare(
            `UPDATE session_messages
             SET role = ?, sender_id = ?, sender_name = ?, reply_to_ext_id = ?,
                 content = ?, rich_meta = ?, created_at = ?
             WHERE id = ?`,
          )
          .run(
            input.role,
            input.sender_id ?? existing.sender_id ?? null,
            input.sender_name ?? existing.sender_name ?? null,
            input.reply_to_ext_id !== undefined ? input.reply_to_ext_id : (existing.reply_to_ext_id ?? null),
            input.content,
            JSON.stringify(mergedRichMeta),
            input.created_at || existing.created_at,
            id,
          );
        return { message: this.getSessionMessage(id)!, created: false };
      }

      this.db
        .prepare(
          `INSERT INTO session_messages (
             id, session_key, ext_id, role, sender_id, sender_name,
             reply_to_ext_id, content, rich_meta, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.session_key,
          input.ext_id,
          input.role,
          input.sender_id ?? null,
          input.sender_name ?? null,
          input.reply_to_ext_id ?? null,
          input.content,
          JSON.stringify(mergedRichMeta),
          input.created_at,
        );
      return { message: this.getSessionMessage(id)!, created: true };
    });
  }

  getSessionMessage(id: string): SessionMessage | null {
    const row = this.db
      .prepare('SELECT * FROM session_messages WHERE id = ?')
      .get(id) as SqlRow | undefined;
    return row ? this.mapSessionMessage(row) : null;
  }

  findSessionMessageByExtId(sessionKey: string, extId: string): SessionMessage | null {
    const row = this.db
      .prepare('SELECT * FROM session_messages WHERE session_key = ? AND ext_id = ?')
      .get(sessionKey, extId) as SqlRow | undefined;
    return row ? this.mapSessionMessage(row) : null;
  }

  markSessionMessagesUndoneByLedgerId(ledgerId: string): SessionMessage[] {
    if (!ledgerId) return [];
    return this.transaction(() => {
      const rows = this.db
        .prepare('SELECT * FROM session_messages WHERE rich_meta LIKE ?')
        .all(`%${ledgerId}%`) as SqlRow[];
      const updated: SessionMessage[] = [];
      for (const row of rows) {
        const msg = this.mapSessionMessage(row);
        if (msg.rich_meta.ledger_id !== ledgerId) continue;
        const nextMeta: SessionMessageRichMeta = {
          ...msg.rich_meta,
          can_undo: false,
          undone: true,
        };
        this.db
          .prepare('UPDATE session_messages SET rich_meta = ? WHERE id = ?')
          .run(JSON.stringify(nextMeta), msg.id);
        const refreshed = this.getSessionMessage(msg.id);
        if (refreshed) updated.push(refreshed);
      }
      return updated;
    });
  }

  markSessionWhisperBookmarked(sessionKey: string, whisperId: number): SessionMessage | null {
    return this.transaction(() => {
      const extMatch = this.findSessionMessageByExtId(sessionKey, `whisper:${whisperId}`);
      if (!extMatch) return null;
      const nextMeta: SessionMessageRichMeta = {
        ...extMatch.rich_meta,
        whisper_id: whisperId,
        bookmarked: true,
      };
      this.db
        .prepare('UPDATE session_messages SET rich_meta = ? WHERE id = ?')
        .run(JSON.stringify(nextMeta), extMatch.id);
      return this.getSessionMessage(extMatch.id);
    });
  }

  listSessionMessages(sessionKey: string, limit = 150): SessionMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM session_messages
         WHERE session_key = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(sessionKey, Math.max(1, Math.min(1000, limit))) as SqlRow[];
    const msgs: SessionMessage[] = [];
    for (let i = rows.length - 1; i >= 0; i--) {
      msgs.push(this.mapSessionMessage(rows[i]!));
    }
    return msgs;
  }

  /**
   * Scans recent `session_messages` and `channel_ring_buffer` for an `om_...` Feishu message ID
   * referencing `imageKey` (critical when `lark-chat-ops` delivered a numeric `msg_id` while
   * `lark-cli` mirrored the `om_...` ID needed by `im +messages-resources-download`).
   */
  findOmMessageIdByImageKey(imageKey: string): string | null {
    const clean = (imageKey ?? '').trim();
    if (!clean || !/^[A-Za-z0-9_.-]{4,128}$/.test(clean)) return null;
    const likePattern = `%${clean}%`;
    const smRow = this.db
      .prepare(
        `SELECT ext_id FROM session_messages
         WHERE ext_id LIKE 'om_%' AND (content LIKE ? OR rich_meta LIKE ?)
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(likePattern, likePattern) as { ext_id?: string } | undefined;
    if (smRow?.ext_id && smRow.ext_id.startsWith('om_')) {
      return smRow.ext_id;
    }
    const ringRow = this.db
      .prepare(
        `SELECT ext_id FROM channel_ring_buffer
         WHERE ext_id LIKE 'om_%' AND (content LIKE ? OR metadata LIKE ?)
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
      )
      .get(likePattern, likePattern) as { ext_id?: string } | undefined;
    if (ringRow?.ext_id && ringRow.ext_id.startsWith('om_')) {
      return ringRow.ext_id;
    }
    return null;
  }

  /**
   * Scans `session_messages` and `channel_ring_buffer` for `imageKey` in numeric `lark:<digits>`
   * sessions so `LarkChatOpsSensor.downloadImageAttachment` can always resolve `(chatId, messageId)`.
   */
  findNumericMessageByImageKey(imageKey: string): { chatId: string; messageId: string } | null {
    const clean = (imageKey ?? '').trim();
    if (!clean || !/^[A-Za-z0-9_.-]{4,128}$/.test(clean)) return null;
    const likePattern = `%${clean}%`;

    const smRows = this.db
      .prepare(
        `SELECT session_key, ext_id FROM session_messages
         WHERE session_key GLOB 'lark:[0-9]*'
           AND ext_id GLOB '[0-9]*'
           AND (content LIKE ? OR rich_meta LIKE ?)
         ORDER BY created_at DESC, rowid DESC
         LIMIT 10`,
      )
      .all(likePattern, likePattern) as Array<{ session_key?: string; ext_id?: string }>;
    for (const row of smRows) {
      const chatId = String(row.session_key ?? '').replace(/^lark:/, '').trim();
      const messageId = String(row.ext_id ?? '').trim();
      if (/^\d{6,}$/.test(chatId) && /^\d+$/.test(messageId)) {
        return { chatId, messageId };
      }
    }

    const ringRows = this.db
      .prepare(
        `SELECT channel_key, ext_id FROM channel_ring_buffer
         WHERE channel_key GLOB 'lark:[0-9]*'
           AND ext_id GLOB '[0-9]*'
           AND (content LIKE ? OR metadata LIKE ?)
         ORDER BY created_at DESC, id DESC
         LIMIT 10`,
      )
      .all(likePattern, likePattern) as Array<{ channel_key?: string; ext_id?: string }>;
    for (const row of ringRows) {
      const chatId = String(row.channel_key ?? '').replace(/^lark:/, '').trim();
      const messageId = String(row.ext_id ?? '').trim();
      if (/^\d{6,}$/.test(chatId) && /^\d+$/.test(messageId)) {
        return { chatId, messageId };
      }
    }

    return null;
  }

  findNumericChatIdByMessageId(messageId: string): string | null {
    const clean = (messageId ?? '').trim();
    if (!/^\d+$/.test(clean)) return null;
    const smRow = this.db
      .prepare(
        `SELECT session_key FROM session_messages
         WHERE ext_id = ? AND session_key GLOB 'lark:[0-9]*'
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(clean) as { session_key?: string } | undefined;
    if (smRow?.session_key) {
      const chatId = smRow.session_key.replace(/^lark:/, '').trim();
      if (/^\d{6,}$/.test(chatId)) return chatId;
    }
    const ringRow = this.db
      .prepare(
        `SELECT channel_key FROM channel_ring_buffer
         WHERE ext_id = ? AND channel_key GLOB 'lark:[0-9]*'
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
      )
      .get(clean) as { channel_key?: string } | undefined;
    if (ringRow?.channel_key) {
      const chatId = ringRow.channel_key.replace(/^lark:/, '').trim();
      if (/^\d{6,}$/.test(chatId)) return chatId;
    }
    return null;
  }

  hasChannelMessageExtId(sessionKey: string, extId: string): boolean {
    if (!sessionKey || !extId) return false;
    const smHit = this.db
      .prepare('SELECT 1 AS hit FROM session_messages WHERE session_key = ? AND ext_id = ? LIMIT 1')
      .get(sessionKey, extId) as { hit?: number } | undefined;
    if (smHit?.hit) return true;
    const ringHit = this.db
      .prepare('SELECT 1 AS hit FROM channel_ring_buffer WHERE channel_key = ? AND ext_id = ? LIMIT 1')
      .get(sessionKey, extId) as { hit?: number } | undefined;
    return Boolean(ringHit?.hit);
  }

  /**
   * Single-source Feishu migration: wipes legacy dual-written `lark:oc_*` rows across
   * `sessions`, `session_messages`, `channel_ring_buffer`, `matters`, and `cursors`,
   * preserving canonical numeric `lark:<digits>` sessions.
   */
  purgeLegacyOcLarkData(): { deletedSessions: number } {
    return this.transaction(() => {
      const sessRes = this.db
        .prepare("DELETE FROM sessions WHERE session_key LIKE 'lark:oc_%'")
        .run();
      this.db
        .prepare("DELETE FROM session_messages WHERE session_key LIKE 'lark:oc_%'")
        .run();
      this.db
        .prepare("DELETE FROM channel_ring_buffer WHERE channel_key LIKE 'lark:oc_%'")
        .run();
      this.db
        .prepare("DELETE FROM matters WHERE origin_session_key LIKE 'lark:oc_%'")
        .run();
      this.db
        .prepare("DELETE FROM cursors WHERE source LIKE 'mirror:chat:oc_%'")
        .run();
      return { deletedSessions: Number(sessRes.changes ?? 0) };
    });
  }

  private mapMatter(row: SqlRow): Matter {
    return {
      id: String(row.id),
      origin_session_key: String(row.origin_session_key),
      origin_title: String(row.origin_title ?? ''),
      anchor_msg_id:
        row.anchor_msg_id === null || row.anchor_msg_id === undefined ? null : String(row.anchor_msg_id),
      sender_id:
        row.sender_id === null || row.sender_id === undefined ? null : String(row.sender_id),
      sender_name:
        row.sender_name === null || row.sender_name === undefined ? null : String(row.sender_name),
      is_vip: Number(row.is_vip ?? 0) !== 0,
      kind: String(row.kind ?? 'reply') as MatterKind,
      category: String(row.category ?? 'fact') as MatterCategory,
      priority: String(row.priority ?? 'briefing') as Matter['priority'],
      status: String(row.status ?? 'pending_approval') as MatterStatus,
      delegation_tier_applied: String(row.delegation_tier_applied ?? 'approve') as DelegationMode,
      redline_reasons: safeJsonParse<string[]>(row.redline_reasons, []),
      countdown_ends_at:
        row.countdown_ends_at === null || row.countdown_ends_at === undefined
          ? null
          : Number(row.countdown_ends_at),
      title: String(row.title ?? ''),
      judgment: String(row.judgment ?? ''),
      confidence: Number(row.confidence ?? 0.75),
      draft_text: String(row.draft_text ?? ''),
      original_draft_text: String(row.original_draft_text ?? ''),
      evidence: safeJsonParse<MatterEvidence[]>(row.evidence, []),
      follow_up_plan: safeJsonParse<MatterPlanStep[]>(row.follow_up_plan, []),
      excluded_memory_ids: safeJsonParse<string[]>(row.excluded_memory_ids, []),
      recommended_action: (String(row.recommended_action ?? 'reply') as Matter['recommended_action']) || 'reply',
      investigation_goal:
        row.investigation_goal === null || row.investigation_goal === undefined
          ? null
          : String(row.investigation_goal),
      investigation_repos: safeJsonParse<string[]>(row.investigation_repos, []),
      investigation_report: safeJsonParse<Matter['investigation_report']>(row.investigation_report, null),
      is_task: Number(row.is_task ?? 0) !== 0,
      task_stage:
        row.task_stage === null || row.task_stage === undefined
          ? null
          : (String(row.task_stage) as Matter['task_stage']),
      task_steps: safeJsonParse<NonNullable<Matter['task_steps']>>(row.task_steps, []),
      task_unread_count: Number(row.task_unread_count ?? 0) || 0,
      external_task_id:
        row.external_task_id === null || row.external_task_id === undefined
          ? null
          : String(row.external_task_id),
      external_task_url:
        row.external_task_url === null || row.external_task_url === undefined
          ? null
          : String(row.external_task_url),
      autopilot_mode:
        row.autopilot_mode === null || row.autopilot_mode === undefined
          ? null
          : String(row.autopilot_mode) === 'auto' || String(row.autopilot_mode) === 'autopilot'
            ? 'auto'
            : 'default',
      autopilot_blocker: safeJsonParse<Matter['autopilot_blocker']>(row.autopilot_blocker, null),
      autopilot_timeline: safeJsonParse<NonNullable<Matter['autopilot_timeline']>>(row.autopilot_timeline, []),
      ppe_env:
        row.ppe_env === null || row.ppe_env === undefined ? null : String(row.ppe_env),
      chain: safeJsonParse<MatterChainNode[]>(row.chain, []),
      scope_Dynamic_chips: safeJsonParse<MatterScopeChip[]>(row.scope_dynamic_chips, []),
      ops: safeJsonParse<ExecutionOp[]>(row.ops, []),
      payload_sha: String(row.payload_sha ?? ''),
      ledger_id: row.ledger_id === null || row.ledger_id === undefined ? null : String(row.ledger_id),
      can_undo: Number(row.can_undo ?? 0) !== 0,
      seen_in_origin_at:
        row.seen_in_origin_at === null || row.seen_in_origin_at === undefined
          ? null
          : Number(row.seen_in_origin_at),
      seen_in_chief_at:
        row.seen_in_chief_at === null || row.seen_in_chief_at === undefined
          ? null
          : Number(row.seen_in_chief_at),
      resolved_via:
        row.resolved_via === null || row.resolved_via === undefined ? null : String(row.resolved_via),
      turn_id: row.turn_id === null || row.turn_id === undefined ? null : String(row.turn_id),
      feishu_msg_id:
        row.feishu_msg_id === null || row.feishu_msg_id === undefined ? null : String(row.feishu_msg_id),
      updated_at: Number(row.updated_at ?? 0),
      created_at: Number(row.created_at ?? 0),
    };
  }

  upsertMatter(input: Omit<Matter, 'payload_sha'> & { payload_sha?: string }): Matter {
    return this.transaction(() => {
      const existing = this.getMatter(input.id);
      const payloadSha =
        input.payload_sha && input.payload_sha.trim()
          ? input.payload_sha.trim()
          : createHash('sha256')
              .update(
                JSON.stringify({
                  id: input.id,
                  origin_session_key: input.origin_session_key,
                  kind: input.kind,
                  category: input.category,
                  draft_text: input.draft_text,
                  ops: input.ops,
                }),
              )
              .digest('hex')
              .slice(0, 24);
      const feishuMsgId =
        input.feishu_msg_id !== undefined ? input.feishu_msg_id : (existing?.feishu_msg_id ?? null);
      const senderId =
        input.sender_id !== undefined ? input.sender_id : (existing?.sender_id ?? null);
      const senderName =
        input.sender_name !== undefined ? input.sender_name : (existing?.sender_name ?? null);
      const isVip =
        input.is_vip !== undefined ? (input.is_vip ? 1 : 0) : (existing?.is_vip ? 1 : 0);
      const followUpPlan =
        input.follow_up_plan !== undefined ? input.follow_up_plan : (existing?.follow_up_plan ?? []);
      const excludedMemoryIds =
        input.excluded_memory_ids !== undefined
          ? input.excluded_memory_ids
          : (existing?.excluded_memory_ids ?? []);
      const recommendedAction =
        input.recommended_action ?? existing?.recommended_action ?? 'reply';
      const investigationGoal =
        input.investigation_goal !== undefined
          ? input.investigation_goal
          : (existing?.investigation_goal ?? null);
      const investigationRepos =
        input.investigation_repos !== undefined
          ? input.investigation_repos
          : (existing?.investigation_repos ?? []);
      const investigationReport =
        input.investigation_report !== undefined
          ? input.investigation_report
          : (existing?.investigation_report ?? null);
      const isTask =
        input.is_task !== undefined ? (input.is_task ? 1 : 0) : (existing?.is_task ? 1 : 0);
      const taskStage =
        input.task_stage !== undefined ? input.task_stage : (existing?.task_stage ?? null);
      const taskSteps =
        input.task_steps !== undefined ? input.task_steps : (existing?.task_steps ?? []);
      const taskUnreadCount =
        input.task_unread_count !== undefined
          ? input.task_unread_count
          : (existing?.task_unread_count ?? 0);
      const externalTaskId =
        input.external_task_id !== undefined
          ? input.external_task_id
          : (existing?.external_task_id ?? null);
      const externalTaskUrl =
        input.external_task_url !== undefined
          ? input.external_task_url
          : (existing?.external_task_url ?? null);
      const autopilotMode =
        input.autopilot_mode !== undefined
          ? input.autopilot_mode
          : (existing?.autopilot_mode ?? null);
      const autopilotBlocker =
        input.autopilot_blocker !== undefined
          ? input.autopilot_blocker
          : (existing?.autopilot_blocker ?? null);
      const autopilotTimeline =
        input.autopilot_timeline !== undefined
          ? input.autopilot_timeline
          : (existing?.autopilot_timeline ?? []);
      const ppeEnv =
        input.ppe_env !== undefined ? input.ppe_env : (existing?.ppe_env ?? null);

      this.db
        .prepare(
          `INSERT INTO matters (
             id, origin_session_key, origin_title, anchor_msg_id, sender_id, sender_name, is_vip,
             kind, category,
             priority, status, delegation_tier_applied, redline_reasons,
             countdown_ends_at, title, judgment, confidence, draft_text,
             original_draft_text, evidence, follow_up_plan, excluded_memory_ids,
             recommended_action, investigation_goal, investigation_repos, investigation_report,
             is_task, task_stage, task_steps, task_unread_count, external_task_id, external_task_url,
             autopilot_mode, autopilot_blocker, autopilot_timeline, ppe_env,
             chain, scope_dynamic_chips, ops,
             payload_sha, ledger_id, can_undo, seen_in_origin_at, seen_in_chief_at,
             resolved_via, turn_id, feishu_msg_id, updated_at, created_at
           ) VALUES (
             ?, ?, ?, ?, ?, ?, ?,
             ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?
           )
           ON CONFLICT(id) DO UPDATE SET
             origin_session_key = excluded.origin_session_key,
             origin_title = excluded.origin_title,
             anchor_msg_id = excluded.anchor_msg_id,
             sender_id = excluded.sender_id,
             sender_name = excluded.sender_name,
             is_vip = excluded.is_vip,
             kind = excluded.kind,
             category = excluded.category,
             priority = excluded.priority,
             status = excluded.status,
             delegation_tier_applied = excluded.delegation_tier_applied,
             redline_reasons = excluded.redline_reasons,
             countdown_ends_at = excluded.countdown_ends_at,
             title = excluded.title,
             judgment = excluded.judgment,
             confidence = excluded.confidence,
             draft_text = excluded.draft_text,
             original_draft_text = excluded.original_draft_text,
             evidence = excluded.evidence,
             follow_up_plan = excluded.follow_up_plan,
             excluded_memory_ids = excluded.excluded_memory_ids,
             recommended_action = excluded.recommended_action,
             investigation_goal = excluded.investigation_goal,
             investigation_repos = excluded.investigation_repos,
             investigation_report = excluded.investigation_report,
             is_task = excluded.is_task,
             task_stage = excluded.task_stage,
             task_steps = excluded.task_steps,
             task_unread_count = excluded.task_unread_count,
             external_task_id = excluded.external_task_id,
             external_task_url = excluded.external_task_url,
             autopilot_mode = excluded.autopilot_mode,
             autopilot_blocker = excluded.autopilot_blocker,
             autopilot_timeline = excluded.autopilot_timeline,
             ppe_env = excluded.ppe_env,
             chain = excluded.chain,
             scope_dynamic_chips = excluded.scope_dynamic_chips,
             ops = excluded.ops,
             payload_sha = excluded.payload_sha,
             ledger_id = excluded.ledger_id,
             can_undo = excluded.can_undo,
             seen_in_origin_at = excluded.seen_in_origin_at,
             seen_in_chief_at = excluded.seen_in_chief_at,
             resolved_via = excluded.resolved_via,
             turn_id = excluded.turn_id,
             feishu_msg_id = excluded.feishu_msg_id,
             updated_at = excluded.updated_at`,
        )
        .run(
          input.id,
          input.origin_session_key,
          input.origin_title,
          input.anchor_msg_id ?? null,
          senderId,
          senderName,
          isVip,
          input.kind,
          input.category,
          input.priority,
          input.status,
          input.delegation_tier_applied,
          JSON.stringify(input.redline_reasons ?? []),
          input.countdown_ends_at ?? null,
          input.title,
          input.judgment,
          input.confidence,
          input.draft_text,
          input.original_draft_text,
          JSON.stringify(input.evidence ?? []),
          JSON.stringify(followUpPlan),
          JSON.stringify(excludedMemoryIds),
          recommendedAction,
          investigationGoal,
          JSON.stringify(investigationRepos),
          investigationReport ? JSON.stringify(investigationReport) : null,
          isTask,
          taskStage,
          JSON.stringify(taskSteps),
          taskUnreadCount,
          externalTaskId,
          externalTaskUrl,
          autopilotMode,
          autopilotBlocker ? JSON.stringify(autopilotBlocker) : null,
          JSON.stringify(autopilotTimeline),
          ppeEnv,
          JSON.stringify(input.chain ?? []),
          JSON.stringify(input.scope_Dynamic_chips ?? []),
          JSON.stringify(input.ops ?? []),
          payloadSha,
          input.ledger_id ?? null,
          input.can_undo ? 1 : 0,
          input.seen_in_origin_at ?? null,
          input.seen_in_chief_at ?? null,
          input.resolved_via ?? null,
          input.turn_id ?? null,
          feishuMsgId,
          input.updated_at,
          existing?.created_at ?? input.created_at,
        );

      this.recomputeSessionStats(input.origin_session_key, input.updated_at);
      this.recomputeSessionStats('chief', input.updated_at);
      return this.getMatter(input.id)!;
    });
  }

  /** v7.0: Returns the active persistent Problem-Solving Task (`is_task=1`, `task_stage!='resolved'`) for a session, if any. */
  findActiveTaskForSession(sessionKey: string): Matter | null {
    const row = this.db
      .prepare(
        `SELECT * FROM matters
         WHERE origin_session_key = ?
           AND is_task = 1
           AND (task_stage IS NULL OR task_stage != 'resolved')
           AND status != 'dismissed'
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(sessionKey) as SqlRow | undefined;
    return row ? this.mapMatter(row) : null;
  }

  getMatter(id: string): Matter | null {
    const row = this.db.prepare('SELECT * FROM matters WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? this.mapMatter(row) : null;
  }

  getMatterByLedgerId(ledgerId: string): Matter | null {
    const row = this.db
      .prepare('SELECT * FROM matters WHERE ledger_id = ? LIMIT 1')
      .get(ledgerId) as SqlRow | undefined;
    return row ? this.mapMatter(row) : null;
  }

  getMatterByFeishuMsgId(feishuMsgId: string): Matter | null {
    if (!feishuMsgId) return null;
    const row = this.db
      .prepare('SELECT * FROM matters WHERE feishu_msg_id = ? LIMIT 1')
      .get(feishuMsgId) as SqlRow | undefined;
    return row ? this.mapMatter(row) : null;
  }

  /**
   * Atomically transitions a Matter's status ONLY if its current status is in `expectedStatuses`.
   * Prevents TOCTOU races between 60s countdown auto-execution and user `intercept`!
   */
  transitionMatterStatusCAS(
    id: string,
    expectedStatuses: MatterStatus[],
    nextStatus: MatterStatus,
    patch: { countdown_ends_at?: number | null; resolved_via?: string | null; updated_at?: number } = {},
  ): Matter | null {
    if (expectedStatuses.length === 0) return null;
    return this.transaction(() => {
      const ts = patch.updated_at ?? Date.now();
      const placeholders = expectedStatuses.map(() => '?').join(', ');
      const sets = ['status = ?', 'updated_at = ?'];
      const params: SQLInputValue[] = [nextStatus, ts];
      if (patch.countdown_ends_at !== undefined) {
        sets.push('countdown_ends_at = ?');
        params.push(patch.countdown_ends_at);
      }
      if (patch.resolved_via !== undefined) {
        sets.push('resolved_via = ?');
        params.push(patch.resolved_via);
      }
      params.push(id, ...expectedStatuses);
      const res = this.db
        .prepare(`UPDATE matters SET ${sets.join(', ')} WHERE id = ? AND status IN (${placeholders})`)
        .run(...params);
      if (Number(res.changes ?? 0) === 0) {
        return null;
      }
      const updated = this.getMatter(id);
      if (updated) {
        this.recomputeSessionStats(updated.origin_session_key, ts);
        this.recomputeSessionStats('chief', ts);
      }
      return updated;
    });
  }

  listMatters(
    opts: { sessionKey?: string; statuses?: MatterStatus[]; limit?: number } = {},
  ): Matter[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (opts.sessionKey) {
      clauses.push('origin_session_key = ?');
      params.push(opts.sessionKey);
    }
    if (opts.statuses && opts.statuses.length > 0) {
      clauses.push(`status IN (${opts.statuses.map(() => '?').join(', ')})`);
      params.push(...opts.statuses);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(500, opts.limit ?? 200));
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM matters ${where} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params) as SqlRow[];
    return rows.map((r) => this.mapMatter(r));
  }

  listOpenMatters(limit = 200): Matter[] {
    return this.listMatters({
      statuses: ['investigating', 'pending_approval', 'delayed_countdown', 'executing', 'intercepted'],
      limit,
    });
  }

  listDueDelayedMatters(nowMs: number = Date.now()): Matter[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM matters
         WHERE status = 'delayed_countdown'
           AND countdown_ends_at IS NOT NULL
           AND countdown_ends_at <= ?
         ORDER BY countdown_ends_at ASC`,
      )
      .all(nowMs) as SqlRow[];
    return rows.map((r) => this.mapMatter(r));
  }

  listActiveDelayedMatters(): Matter[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM matters
         WHERE status = 'delayed_countdown'
           AND countdown_ends_at IS NOT NULL
         ORDER BY countdown_ends_at ASC`,
      )
      .all() as SqlRow[];
    return rows.map((r) => this.mapMatter(r));
  }

  markMattersSeenInOrigin(sessionKey: string, ts: number = Date.now()): Matter[] {
    return this.transaction(() => {
      const openRows = this.db
        .prepare(
          `SELECT id FROM matters
           WHERE origin_session_key = ?
             AND seen_in_origin_at IS NULL
             AND status IN ('investigating', 'pending_approval', 'delayed_countdown', 'intercepted', 'sent')`,
        )
        .all(sessionKey) as SqlRow[];
      if (openRows.length === 0) return [];
      const stmt = this.db.prepare('UPDATE matters SET seen_in_origin_at = ? WHERE id = ?');
      const updated: Matter[] = [];
      for (const r of openRows) {
        const id = String(r.id);
        stmt.run(ts, id);
        const m = this.getMatter(id);
        if (m) updated.push(m);
      }
      return updated;
    });
  }

  markMattersSeenInChief(matterIds: string[], ts: number = Date.now()): void {
    if (matterIds.length === 0) return;
    this.transaction(() => {
      const stmt = this.db.prepare(
        'UPDATE matters SET seen_in_chief_at = COALESCE(seen_in_chief_at, ?) WHERE id = ?',
      );
      for (const id of matterIds) {
        stmt.run(ts, id);
      }
    });
  }

  attachMatterFeishuMessage(matterId: string, feishuMsgId: string): Matter | null {
    this.db
      .prepare('UPDATE matters SET feishu_msg_id = ? WHERE id = ?')
      .run(feishuMsgId, matterId);
    return this.getMatter(matterId);
  }

  private mapDelegationRule(row: SqlRow): DelegationRule {
    return {
      id: String(row.id),
      scope_type: String(row.scope_type) as DelegationRule['scope_type'],
      scope_target: String(row.scope_target),
      category:
        row.category === null || row.category === undefined || String(row.category) === ''
          ? null
          : (String(row.category) as MatterCategory),
      mode: String(row.mode ?? 'approve') as DelegationMode,
      delay_seconds: Number(row.delay_seconds ?? 60),
      label: String(row.label ?? ''),
      note: typeof row.note === 'string' && row.note ? row.note : undefined,
      enabled: Number(row.enabled ?? 1) !== 0,
      created_at: Number(row.created_at ?? 0),
      updated_at: Number(row.updated_at ?? 0),
    };
  }

  upsertDelegationRule(input: DelegationRuleInput, ts: number = Date.now()): DelegationRule {
    return this.transaction(() => {
      const normalizedCat = input.category ?? null;
      let ruleId = input.id?.trim();
      if (!ruleId) {
        const existingRow = this.db
          .prepare(
            `SELECT id FROM delegation_rules
             WHERE scope_type = ? AND scope_target = ? AND COALESCE(category, '') = COALESCE(?, '')
             LIMIT 1`,
          )
          .get(input.scope_type, input.scope_target, normalizedCat) as SqlRow | undefined;
        ruleId = existingRow ? String(existingRow.id) : `dr_${randomUUID().slice(0, 10)}`;
      }
      const existingRowFull = this.db
        .prepare('SELECT * FROM delegation_rules WHERE id = ?')
        .get(ruleId) as SqlRow | undefined;
      const existing = existingRowFull ? this.mapDelegationRule(existingRowFull) : null;
      const rawDelay =
        input.delay_seconds !== undefined
          ? input.delay_seconds
          : (existing?.delay_seconds ?? 60);
      const delaySeconds = Math.max(5, Math.min(600, Math.round(rawDelay)));
      const label =
        input.label?.trim() ||
        existing?.label ||
        `${input.scope_type}:${input.scope_target}${normalizedCat ? ` (${normalizedCat})` : ''} -> ${input.mode}`;
      const note =
        input.note !== undefined ? input.note.trim() : (existing?.note ?? '');
      const enabled =
        input.enabled !== undefined
          ? (input.enabled ? 1 : 0)
          : (existing ? (existing.enabled ? 1 : 0) : 1);

      this.db
        .prepare(
          `INSERT INTO delegation_rules (
             id, scope_type, scope_target, category, mode, delay_seconds,
             label, note, enabled, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             scope_type = excluded.scope_type,
             scope_target = excluded.scope_target,
             category = excluded.category,
             mode = excluded.mode,
             delay_seconds = excluded.delay_seconds,
             label = excluded.label,
             note = excluded.note,
             enabled = excluded.enabled,
             updated_at = excluded.updated_at`,
        )
        .run(
          ruleId,
          input.scope_type,
          input.scope_target,
          normalizedCat,
          input.mode,
          delaySeconds,
          label,
          note,
          enabled,
          existing ? existing.created_at : ts,
          ts,
        );

      if (input.scope_type === 'session' && !normalizedCat && enabled === 1) {
        const sess = this.getSession(input.scope_target);
        if (sess) {
          this.db
            .prepare('UPDATE sessions SET delegation_mode = ?, updated_at = ? WHERE session_key = ?')
            .run(input.mode, ts, input.scope_target);
        }
      }

      const row = this.db
        .prepare('SELECT * FROM delegation_rules WHERE id = ?')
        .get(ruleId) as SqlRow;
      return this.mapDelegationRule(row);
    });
  }

  deleteDelegationRule(id: string): boolean {
    const res = this.db.prepare('DELETE FROM delegation_rules WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }

  listDelegationRules(opts: { enabledOnly?: boolean } = {}): DelegationRule[] {
    const rows = (
      opts.enabledOnly
        ? this.db
            .prepare('SELECT * FROM delegation_rules WHERE enabled = 1 ORDER BY updated_at DESC')
            .all()
        : this.db.prepare('SELECT * FROM delegation_rules ORDER BY updated_at DESC').all()
    ) as SqlRow[];
    return rows.map((r) => this.mapDelegationRule(r));
  }

  getGlobalAutopilotMode(nowMs: number = Date.now()): AutopilotMode {
    const pause = this.getGlobalPause(nowMs);
    if (pause.paused) return 'default';
    const row = this.db
      .prepare("SELECT v FROM user_state WHERE k = 'global_autopilot_mode'")
      .get() as SqlRow | undefined;
    const raw = typeof row?.v === 'string' ? row.v.trim() : '';
    if (raw === 'auto' || raw === 'autopilot') {
      return 'auto';
    }
    return 'default';
  }

  setGlobalAutopilotMode(mode: AutopilotMode, nowMs: number = Date.now()): AutopilotMode {
    const normalized: AutopilotMode = mode === 'auto' ? 'auto' : 'default';
    const stmt = this.db.prepare(
      `INSERT INTO user_state (k, v, at) VALUES (?, ?, ?)
       ON CONFLICT(k) DO UPDATE SET v = excluded.v, at = excluded.at`,
    );
    stmt.run('global_autopilot_mode', normalized, nowMs);
    // Sync legacy global_pause flag: `default` = ask before acting externally (like before), `auto` = AI advances except sensitive redlines
    this.setGlobalPause(normalized === 'default', null, nowMs);
    return normalized;
  }

  getGlobalPause(nowMs: number = Date.now()): GlobalPauseState {
    const pRow = this.db
      .prepare("SELECT v FROM user_state WHERE k = 'global_pause_paused'")
      .get() as SqlRow | undefined;
    const uRow = this.db
      .prepare("SELECT v FROM user_state WHERE k = 'global_pause_until'")
      .get() as SqlRow | undefined;
    const paused = pRow?.v === 'true';
    const untilRaw = uRow?.v ? Number(uRow.v) : null;
    const until = untilRaw !== null && Number.isFinite(untilRaw) && untilRaw > 0 ? untilRaw : null;
    if (paused && until !== null && until <= nowMs) {
      this.setGlobalPause(false, null, nowMs);
      return { paused: false, until: null };
    }
    return { paused, until: paused ? until : null };
  }

  setGlobalPause(
    paused: boolean,
    until: number | null = null,
    ts: number = Date.now(),
  ): GlobalPauseState {
    const effectiveUntil = paused ? until : null;
    this.transaction(() => {
      const stmt = this.db.prepare(
        `INSERT INTO user_state (k, v, at) VALUES (?, ?, ?)
         ON CONFLICT(k) DO UPDATE SET v = excluded.v, at = excluded.at`,
      );
      stmt.run('global_pause_paused', paused ? 'true' : 'false', ts);
      stmt.run('global_pause_until', effectiveUntil !== null ? String(effectiveUntil) : '', ts);
    });
    return { paused, until: effectiveUntil };
  }

  private mapTraceEvent(row: SqlRow): TraceEvent {
    return {
      id: Number(row.id),
      turn_id: String(row.turn_id),
      session_key: String(row.session_key),
      matter_id: row.matter_id === null || row.matter_id === undefined ? null : String(row.matter_id),
      seq: Number(row.seq ?? 0),
      kind: String(row.kind) as TraceEventKind,
      title: row.title === null || row.title === undefined ? undefined : String(row.title),
      content: row.content === null || row.content === undefined ? undefined : String(row.content),
      tool_name: row.tool_name === null || row.tool_name === undefined ? undefined : String(row.tool_name),
      command: row.command === null || row.command === undefined ? undefined : String(row.command),
      exit_code: row.exit_code === null || row.exit_code === undefined ? null : Number(row.exit_code),
      duration_ms:
        row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
      confidence:
        row.confidence === null || row.confidence === undefined ? null : Number(row.confidence),
      created_at: Number(row.created_at ?? 0),
    };
  }

  appendTraceEvent(ev: Omit<TraceEvent, 'id' | 'seq'> & { seq?: number }): TraceEvent {
    return this.transaction(() => {
      let seq = ev.seq;
      if (seq === undefined) {
        const maxRow = this.db
          .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM trace_events WHERE turn_id = ?')
          .get(ev.turn_id) as SqlRow | undefined;
        seq = Number(maxRow?.max_seq ?? 0) + 1;
      }
      const res = this.db
        .prepare(
          `INSERT INTO trace_events (
             turn_id, session_key, matter_id, seq, kind, title, content,
             tool_name, command, exit_code, duration_ms, confidence, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          ev.turn_id,
          ev.session_key,
          ev.matter_id ?? null,
          seq,
          ev.kind,
          ev.title ?? null,
          ev.content ?? null,
          ev.tool_name ?? null,
          ev.command ?? null,
          ev.exit_code ?? null,
          ev.duration_ms ?? null,
          ev.confidence ?? null,
          ev.created_at,
        );
      return {
        ...ev,
        id: Number(res.lastInsertRowid),
        seq,
      };
    });
  }

  listTraceEventsByTurn(turnId: string): TraceEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM trace_events WHERE turn_id = ? ORDER BY seq ASC, id ASC')
      .all(turnId) as SqlRow[];
    return rows.map((r) => this.mapTraceEvent(r));
  }

  listRecentTracesBySession(sessionKey: string, limit = 200): Record<string, TraceEvent[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM trace_events
         WHERE session_key = ?
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(sessionKey, Math.max(1, Math.min(1000, limit))) as SqlRow[];
    const byTurn: Record<string, TraceEvent[]> = {};
    for (let i = rows.length - 1; i >= 0; i--) {
      const ev = this.mapTraceEvent(rows[i]!);
      if (!byTurn[ev.turn_id]) byTurn[ev.turn_id] = [];
      byTurn[ev.turn_id]!.push(ev);
    }
    return byTurn;
  }

  // ─── SupaMec 3.0: A2UI Message State, Ring Buffer, Connectors, Live Watchers, Autonomy & Knowledge ───

  updateSessionMessageRichMeta(
    messageId: string,
    updater: (prev: SessionMessageRichMeta) => SessionMessageRichMeta,
  ): SessionMessage | null {
    return this.transaction(() => {
      const existing = this.getSessionMessage(messageId);
      if (!existing) return null;
      const nextMeta = updater(existing.rich_meta);
      this.db
        .prepare('UPDATE session_messages SET rich_meta = ? WHERE id = ?')
        .run(JSON.stringify(nextMeta), messageId);
      return this.getSessionMessage(messageId);
    });
  }

  updateA2UIActionButtonState(
    messageId: string,
    actionId: string,
    state: 'idle' | 'loading' | 'done' | 'disabled',
  ): SessionMessage | null {
    return this.updateSessionMessageRichMeta(messageId, (prev) => {
      if (!prev.a2ui || !Array.isArray(prev.a2ui.actions)) return prev;
      return {
        ...prev,
        a2ui: {
          ...prev.a2ui,
          actions: prev.a2ui.actions.map((btn) =>
            btn.id === actionId ? { ...btn, state } : btn,
          ),
        },
      };
    });
  }

  private mapChannelRingMessage(row: SqlRow): ChannelRingMessage {
    return {
      id: Number(row.id),
      channel_key: String(row.channel_key),
      ext_id: String(row.ext_id),
      sender_id: row.sender_id === null || row.sender_id === undefined ? null : String(row.sender_id),
      sender_name: row.sender_name === null || row.sender_name === undefined ? null : String(row.sender_name),
      sender_type: row.sender_type === null || row.sender_type === undefined ? null : String(row.sender_type),
      content: String(row.content ?? ''),
      is_self: Number(row.is_self ?? 0) !== 0,
      is_at_me: Number(row.is_at_me ?? 0) !== 0,
      reply_to_ext_id:
        row.reply_to_ext_id === null || row.reply_to_ext_id === undefined
          ? null
          : String(row.reply_to_ext_id),
      metadata: safeJsonParse<Record<string, unknown>>(row.metadata, {}),
      created_at: Number(row.created_at ?? 0),
    };
  }

  /**
   * Inserts a message into `channel_ring_buffer` and atomically prunes older rows for the same
   * `channel_key` so storage NEVER exceeds `maxPerChannel` (default 80) rows per channel!
   */
  pushChannelRingMessage(
    msg: Omit<ChannelRingMessage, 'id' | 'metadata'> & { metadata?: Record<string, unknown> },
    maxPerChannel = 80,
  ): { entry: ChannelRingMessage; inserted: boolean; pruned: number } {
    const cap = Math.max(1, Math.min(500, Math.floor(maxPerChannel)));
    return this.transaction(() => {
      const existing = this.db
        .prepare('SELECT id FROM channel_ring_buffer WHERE channel_key = ? AND ext_id = ?')
        .get(msg.channel_key, msg.ext_id) as SqlRow | undefined;

      this.db
        .prepare(
          `INSERT INTO channel_ring_buffer (
             channel_key, ext_id, sender_id, sender_name, sender_type, content,
             is_self, is_at_me, reply_to_ext_id, metadata, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(channel_key, ext_id) DO UPDATE SET
             sender_id = excluded.sender_id,
             sender_name = excluded.sender_name,
             sender_type = excluded.sender_type,
             content = excluded.content,
             is_self = excluded.is_self,
             is_at_me = excluded.is_at_me,
             reply_to_ext_id = excluded.reply_to_ext_id,
             metadata = excluded.metadata,
             created_at = excluded.created_at`,
        )
        .run(
          msg.channel_key,
          msg.ext_id,
          msg.sender_id ?? null,
          msg.sender_name ?? null,
          msg.sender_type ?? null,
          msg.content,
          msg.is_self ? 1 : 0,
          msg.is_at_me ? 1 : 0,
          msg.reply_to_ext_id ?? null,
          JSON.stringify(msg.metadata ?? {}),
          msg.created_at,
        );

      const pruneRes = this.db
        .prepare(
          `DELETE FROM channel_ring_buffer
           WHERE channel_key = ?
             AND id NOT IN (
               SELECT id FROM channel_ring_buffer
               WHERE channel_key = ?
               ORDER BY created_at DESC, id DESC
               LIMIT ?
             )`,
        )
        .run(msg.channel_key, msg.channel_key, cap);

      const savedRow = this.db
        .prepare('SELECT * FROM channel_ring_buffer WHERE channel_key = ? AND ext_id = ?')
        .get(msg.channel_key, msg.ext_id) as SqlRow | undefined;

      const entry: ChannelRingMessage = savedRow
        ? this.mapChannelRingMessage(savedRow)
        : {
            ...msg,
            metadata: msg.metadata ?? {},
          };
      return {
        entry,
        inserted: !existing,
        pruned: Number(pruneRes.changes ?? 0),
      };
    });
  }

  listChannelRingMessages(channelKey: string, limit = 80): ChannelRingMessage[] {
    const cap = Math.max(1, Math.min(500, limit));
    const rows = this.db
      .prepare(
        `SELECT * FROM channel_ring_buffer
         WHERE channel_key = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(channelKey, cap) as SqlRow[];
    const out: ChannelRingMessage[] = [];
    for (let i = rows.length - 1; i >= 0; i--) {
      out.push(this.mapChannelRingMessage(rows[i]!));
    }
    return out;
  }

  countChannelRingMessages(channelKey?: string): number {
    const row = (
      channelKey
        ? this.db
            .prepare('SELECT COUNT(*) AS cnt FROM channel_ring_buffer WHERE channel_key = ?')
            .get(channelKey)
        : this.db.prepare('SELECT COUNT(*) AS cnt FROM channel_ring_buffer').get()
    ) as SqlRow | undefined;
    return Number(row?.cnt ?? 0);
  }

  private mapPlatformConnector(row: SqlRow): PlatformConnector {
    return {
      id: String(row.id),
      kind: String(row.kind) as PlatformConnectorKind,
      name: String(row.name ?? ''),
      enabled: Number(row.enabled ?? 0) !== 0,
      config: safeJsonParse<Record<string, unknown>>(row.config, {}),
      cursor_value: String(row.cursor_value ?? ''),
      base_interval_s: Number(row.base_interval_s ?? 60),
      current_interval_s: Number(row.current_interval_s ?? 60),
      consecutive_empty: Number(row.consecutive_empty ?? 0),
      last_polled_at:
        row.last_polled_at === null || row.last_polled_at === undefined
          ? null
          : Number(row.last_polled_at),
      last_hit_at:
        row.last_hit_at === null || row.last_hit_at === undefined ? null : Number(row.last_hit_at),
      next_poll_at: Number(row.next_poll_at ?? 0),
      last_error: row.last_error === null || row.last_error === undefined ? null : String(row.last_error),
      route_session_key: String(row.route_session_key ?? 'chief'),
      created_at: Number(row.created_at ?? 0),
      updated_at: Number(row.updated_at ?? 0),
    };
  }

  upsertPlatformConnector(
    input: Partial<PlatformConnector> & { id?: string; kind: PlatformConnectorKind; name?: string },
    ts: number = Date.now(),
  ): PlatformConnector {
    return this.transaction(() => {
      const id = input.id?.trim() || `conn_${input.kind}_${randomUUID().slice(0, 8)}`;
      const existing = this.getPlatformConnector(id);
      const baseInterval = Math.max(
        10,
        Math.min(3600, Math.round(input.base_interval_s ?? existing?.base_interval_s ?? 120)),
      );
      const currentInterval = Math.max(
        10,
        Math.min(
          baseInterval * 4,
          Math.round(input.current_interval_s ?? existing?.current_interval_s ?? baseInterval),
        ),
      );
      const mergedConfig = {
        ...(existing?.config ?? {}),
        ...(input.config ?? {}),
      };
      this.db
        .prepare(
          `INSERT INTO platform_connectors (
             id, kind, name, enabled, config, cursor_value, base_interval_s, current_interval_s,
             consecutive_empty, last_polled_at, last_hit_at, next_poll_at, last_error,
             route_session_key, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             kind = excluded.kind,
             name = excluded.name,
             enabled = excluded.enabled,
             config = excluded.config,
             cursor_value = excluded.cursor_value,
             base_interval_s = excluded.base_interval_s,
             current_interval_s = excluded.current_interval_s,
             consecutive_empty = excluded.consecutive_empty,
             last_polled_at = excluded.last_polled_at,
             last_hit_at = excluded.last_hit_at,
             next_poll_at = excluded.next_poll_at,
             last_error = excluded.last_error,
             route_session_key = excluded.route_session_key,
             updated_at = excluded.updated_at`,
        )
        .run(
          id,
          input.kind,
          input.name?.trim() || existing?.name || input.kind,
          input.enabled !== undefined ? (input.enabled ? 1 : 0) : (existing?.enabled ? 1 : 0),
          JSON.stringify(mergedConfig),
          input.cursor_value !== undefined ? input.cursor_value : (existing?.cursor_value ?? ''),
          baseInterval,
          currentInterval,
          input.consecutive_empty ?? existing?.consecutive_empty ?? 0,
          input.last_polled_at !== undefined ? input.last_polled_at : (existing?.last_polled_at ?? null),
          input.last_hit_at !== undefined ? input.last_hit_at : (existing?.last_hit_at ?? null),
          input.next_poll_at !== undefined ? input.next_poll_at : (existing?.next_poll_at ?? 0),
          input.last_error !== undefined ? input.last_error : (existing?.last_error ?? null),
          input.route_session_key ?? existing?.route_session_key ?? 'chief',
          existing?.created_at ?? ts,
          ts,
        );
      return this.getPlatformConnector(id)!;
    });
  }

  getPlatformConnector(id: string): PlatformConnector | null {
    const row = this.db
      .prepare('SELECT * FROM platform_connectors WHERE id = ?')
      .get(id) as SqlRow | undefined;
    return row ? this.mapPlatformConnector(row) : null;
  }

  findPlatformConnectorByKind(kind: PlatformConnectorKind): PlatformConnector | null {
    const row = this.db
      .prepare('SELECT * FROM platform_connectors WHERE kind = ? ORDER BY created_at ASC LIMIT 1')
      .get(kind) as SqlRow | undefined;
    return row ? this.mapPlatformConnector(row) : null;
  }

  listPlatformConnectors(opts: { enabledOnly?: boolean } = {}): PlatformConnector[] {
    const rows = (
      opts.enabledOnly
        ? this.db
            .prepare('SELECT * FROM platform_connectors WHERE enabled = 1 ORDER BY created_at ASC')
            .all()
        : this.db
            .prepare('SELECT * FROM platform_connectors ORDER BY enabled DESC, created_at ASC')
            .all()
    ) as SqlRow[];
    return rows.map((r) => this.mapPlatformConnector(r));
  }

  deletePlatformConnector(id: string): boolean {
    const res = this.db.prepare('DELETE FROM platform_connectors WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }

  private mapLiveWatcher(row: SqlRow): LiveWatcher {
    const status = String(row.status ?? 'active') as LiveWatcherStatus;
    const rawStage = row.stage ? String(row.stage) : '';
    const defaultStage: LiveWatcherStage =
      status === 'cancelled'
        ? 'done'
        : status === 'triggered' || status === 'expired'
          ? 'needs_you'
          : 'waiting';
    const stage: LiveWatcherStage =
      rawStage === 'waiting' ||
      rawStage === 'investigating' ||
      rawStage === 'needs_you' ||
      rawStage === 'done'
        ? rawStage
        : defaultStage;
    return {
      id: String(row.id),
      title: String(row.title ?? ''),
      origin: String(row.origin ?? 'user_explicit') as LiveWatcherOrigin,
      source_kind: String(row.source_kind ?? 'any') as LiveWatcherSourceKind,
      target_chat_id:
        row.target_chat_id === null || row.target_chat_id === undefined ? null : String(row.target_chat_id),
      target_sender_id:
        row.target_sender_id === null || row.target_sender_id === undefined
          ? null
          : String(row.target_sender_id),
      target_sender_name:
        row.target_sender_name === null || row.target_sender_name === undefined
          ? null
          : String(row.target_sender_name),
      match_keywords: safeJsonParse<string[]>(row.match_keywords, []),
      condition_desc: String(row.condition_desc ?? ''),
      on_match_action: String(row.on_match_action ?? 'notify') as LiveWatcherAction,
      action_prompt:
        row.action_prompt === null || row.action_prompt === undefined ? null : String(row.action_prompt),
      route_session_key: String(row.route_session_key ?? 'chief'),
      status,
      stage,
      progress_note:
        row.progress_note === null || row.progress_note === undefined ? null : String(row.progress_note),
      matter_id: row.matter_id === null || row.matter_id === undefined ? null : String(row.matter_id),
      deadline_at:
        row.deadline_at === null || row.deadline_at === undefined ? null : Number(row.deadline_at),
      triggered_at:
        row.triggered_at === null || row.triggered_at === undefined ? null : Number(row.triggered_at),
      trigger_summary:
        row.trigger_summary === null || row.trigger_summary === undefined
          ? null
          : String(row.trigger_summary),
      created_at: Number(row.created_at ?? 0),
      updated_at: Number(row.updated_at ?? 0),
    };
  }

  upsertLiveWatcher(
    input: Partial<LiveWatcher> & { id?: string; title?: string },
    ts: number = Date.now(),
  ): LiveWatcher {
    return this.transaction(() => {
      const id = input.id?.trim() || `w_${randomUUID().slice(0, 10)}`;
      const existing = this.getLiveWatcher(id);
      const keywords = Array.isArray(input.match_keywords)
        ? [...new Set(input.match_keywords.map((k) => k.trim()).filter(Boolean))]
        : (existing?.match_keywords ?? []);
      const nextStatus: LiveWatcherStatus = input.status ?? existing?.status ?? 'active';
      const derivedStage: LiveWatcherStage =
        nextStatus === 'cancelled'
          ? 'done'
          : nextStatus === 'triggered' || nextStatus === 'expired'
            ? 'needs_you'
            : 'waiting';
      const nextStage: LiveWatcherStage =
        input.stage ?? (input.status && input.status !== existing?.status ? derivedStage : (existing?.stage ?? derivedStage));
      this.db
        .prepare(
          `INSERT INTO live_watchers (
             id, title, origin, source_kind, target_chat_id, target_sender_id, target_sender_name,
             match_keywords, condition_desc, on_match_action, action_prompt, route_session_key,
             status, stage, progress_note, matter_id, deadline_at, triggered_at, trigger_summary, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             origin = excluded.origin,
             source_kind = excluded.source_kind,
             target_chat_id = excluded.target_chat_id,
             target_sender_id = excluded.target_sender_id,
             target_sender_name = excluded.target_sender_name,
             match_keywords = excluded.match_keywords,
             condition_desc = excluded.condition_desc,
             on_match_action = excluded.on_match_action,
             action_prompt = excluded.action_prompt,
             route_session_key = excluded.route_session_key,
             status = excluded.status,
             stage = excluded.stage,
             progress_note = excluded.progress_note,
             matter_id = excluded.matter_id,
             deadline_at = excluded.deadline_at,
             triggered_at = excluded.triggered_at,
             trigger_summary = excluded.trigger_summary,
             updated_at = excluded.updated_at`,
        )
        .run(
          id,
          input.title?.trim() || existing?.title || '未命名盯盘',
          input.origin ?? existing?.origin ?? 'user_explicit',
          input.source_kind ?? existing?.source_kind ?? 'any',
          input.target_chat_id !== undefined ? input.target_chat_id : (existing?.target_chat_id ?? null),
          input.target_sender_id !== undefined ? input.target_sender_id : (existing?.target_sender_id ?? null),
          input.target_sender_name !== undefined
            ? input.target_sender_name
            : (existing?.target_sender_name ?? null),
          JSON.stringify(keywords),
          input.condition_desc !== undefined ? input.condition_desc : (existing?.condition_desc ?? ''),
          input.on_match_action ?? existing?.on_match_action ?? 'notify',
          input.action_prompt !== undefined ? input.action_prompt : (existing?.action_prompt ?? null),
          input.route_session_key ?? existing?.route_session_key ?? 'chief',
          nextStatus,
          nextStage,
          input.progress_note !== undefined ? input.progress_note : (existing?.progress_note ?? null),
          input.matter_id !== undefined ? input.matter_id : (existing?.matter_id ?? null),
          input.deadline_at !== undefined ? input.deadline_at : (existing?.deadline_at ?? null),
          input.triggered_at !== undefined ? input.triggered_at : (existing?.triggered_at ?? null),
          input.trigger_summary !== undefined ? input.trigger_summary : (existing?.trigger_summary ?? null),
          existing?.created_at ?? ts,
          ts,
        );
      return this.getLiveWatcher(id)!;
    });
  }

  getLiveWatcher(id: string): LiveWatcher | null {
    const row = this.db
      .prepare('SELECT * FROM live_watchers WHERE id = ?')
      .get(id) as SqlRow | undefined;
    return row ? this.mapLiveWatcher(row) : null;
  }

  listLiveWatchers(opts: { statuses?: LiveWatcherStatus[]; limit?: number } = {}): LiveWatcher[] {
    const limit = Math.max(1, Math.min(500, opts.limit ?? 200));
    const rows = (
      opts.statuses && opts.statuses.length > 0
        ? this.db
            .prepare(
              `SELECT * FROM live_watchers
               WHERE status IN (${opts.statuses.map(() => '?').join(', ')})
               ORDER BY updated_at DESC
               LIMIT ?`,
            )
            .all(...opts.statuses, limit)
        : this.db
            .prepare('SELECT * FROM live_watchers ORDER BY updated_at DESC LIMIT ?')
            .all(limit)
    ) as SqlRow[];
    return rows.map((r) => this.mapLiveWatcher(r));
  }

  deleteLiveWatcher(id: string): boolean {
    const res = this.db.prepare('DELETE FROM live_watchers WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }

  private mapAutonomyRule(row: SqlRow): AutonomyRule {
    return {
      id: String(row.id),
      direction: String(row.direction ?? 'ask_first') as AutonomyDirection,
      scope_hint: String(row.scope_hint ?? ''),
      target_chat_id:
        row.target_chat_id === null || row.target_chat_id === undefined ? null : String(row.target_chat_id),
      target_sender_id:
        row.target_sender_id === null || row.target_sender_id === undefined
          ? null
          : String(row.target_sender_id),
      target_sender_name:
        row.target_sender_name === null || row.target_sender_name === undefined
          ? null
          : String(row.target_sender_name),
      category:
        row.category === null || row.category === undefined || String(row.category) === ''
          ? null
          : (String(row.category) as MatterCategory),
      keywords: safeJsonParse<string[]>(row.keywords, []),
      description: String(row.description ?? ''),
      source: String(row.source ?? 'a2ui_click') as AutonomyRule['source'],
      enabled: Number(row.enabled ?? 1) !== 0,
      created_at: Number(row.created_at ?? 0),
      updated_at: Number(row.updated_at ?? 0),
    };
  }

  upsertAutonomyRule(
    input: Partial<AutonomyRule> & { direction: AutonomyDirection; scope_hint: string },
    ts: number = Date.now(),
  ): AutonomyRule {
    return this.transaction(() => {
      let id = input.id?.trim();
      const scopeClean = input.scope_hint.trim();
      if (!id && scopeClean) {
        const existingMatch = this.db
          .prepare(
            `SELECT id FROM autonomy_rules
             WHERE lower(scope_hint) = lower(?)
               AND COALESCE(target_chat_id, '') = COALESCE(?, '')
               AND COALESCE(target_sender_id, '') = COALESCE(?, '')
             LIMIT 1`,
          )
          .get(
            scopeClean,
            input.target_chat_id ?? null,
            input.target_sender_id ?? null,
          ) as SqlRow | undefined;
        if (existingMatch) {
          id = String(existingMatch.id);
        } else if (input.target_chat_id) {
          // Match same target chat + sender + category in-place so toggling direction never creates duplicates!
          const byTarget = this.db
            .prepare(
              `SELECT id FROM autonomy_rules
               WHERE target_chat_id = ?
                 AND COALESCE(target_sender_id, '') = COALESCE(?, '')
                 AND COALESCE(category, '') = COALESCE(?, '')
               LIMIT 1`,
            )
            .get(
              input.target_chat_id,
              input.target_sender_id ?? null,
              input.category ?? null,
            ) as SqlRow | undefined;
          if (byTarget) id = String(byTarget.id);
        } else if (!input.target_sender_id) {
          // If toggling by scope_hint alone without explicit target fields, reuse unique matching rule in-place
          const byScope = this.db
            .prepare(`SELECT id FROM autonomy_rules WHERE lower(scope_hint) = lower(?) LIMIT 2`)
            .all(scopeClean) as SqlRow[];
          if (byScope.length === 1) {
            id = String(byScope[0]!.id);
          }
        }
      }
      if (!id) {
        id = `ar_${randomUUID().slice(0, 10)}`;
      }
      const existing = this.getAutonomyRule(id);
      const effectiveScope = scopeClean || existing?.scope_hint || '常规协作事项';
      const keywords = Array.isArray(input.keywords)
        ? [...new Set(input.keywords.map((k) => k.trim()).filter(Boolean))]
        : (existing?.keywords ?? []);
      const directionChanged = Boolean(existing && existing.direction !== input.direction);
      const description =
        input.description?.trim() ||
        (!directionChanged ? existing?.description : undefined) ||
        (input.direction === 'ask_first'
          ? `涉及「${effectiveScope}」先请示我再发`
          : `涉及「${effectiveScope}」可自主办完后汇报`);

      const nextChatId =
        input.target_chat_id !== undefined && input.target_chat_id !== null
          ? input.target_chat_id
          : input.target_chat_id === null && !existing
            ? null
            : (existing?.target_chat_id ?? null);
      const nextSenderId =
        input.target_sender_id !== undefined && input.target_sender_id !== null
          ? input.target_sender_id
          : input.target_sender_id === null && !existing
            ? null
            : (existing?.target_sender_id ?? null);
      const nextSenderName =
        input.target_sender_name !== undefined && input.target_sender_name !== null
          ? input.target_sender_name
          : input.target_sender_name === null && !existing
            ? null
            : (existing?.target_sender_name ?? null);
      const nextCategory =
        input.category !== undefined && input.category !== null
          ? input.category
          : input.category === null && !existing
            ? null
            : (existing?.category ?? null);

      this.db
        .prepare(
          `INSERT INTO autonomy_rules (
             id, direction, scope_hint, target_chat_id, target_sender_id, target_sender_name,
             category, keywords, description, source, enabled, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             direction = excluded.direction,
             scope_hint = excluded.scope_hint,
             target_chat_id = excluded.target_chat_id,
             target_sender_id = excluded.target_sender_id,
             target_sender_name = excluded.target_sender_name,
             category = excluded.category,
             keywords = excluded.keywords,
             description = excluded.description,
             source = excluded.source,
             enabled = excluded.enabled,
             updated_at = excluded.updated_at`,
        )
        .run(
          id,
          input.direction,
          effectiveScope,
          nextChatId,
          nextSenderId,
          nextSenderName,
          nextCategory,
          JSON.stringify(keywords),
          description,
          input.source ?? existing?.source ?? 'a2ui_click',
          input.enabled !== undefined ? (input.enabled ? 1 : 0) : (existing ? (existing.enabled ? 1 : 0) : 1),
          existing?.created_at ?? ts,
          ts,
        );
      return this.getAutonomyRule(id)!;
    });
  }

  getAutonomyRule(id: string): AutonomyRule | null {
    const row = this.db
      .prepare('SELECT * FROM autonomy_rules WHERE id = ?')
      .get(id) as SqlRow | undefined;
    return row ? this.mapAutonomyRule(row) : null;
  }

  listAutonomyRules(opts: { enabledOnly?: boolean } = {}): AutonomyRule[] {
    const rows = (
      opts.enabledOnly
        ? this.db
            .prepare('SELECT * FROM autonomy_rules WHERE enabled = 1 ORDER BY updated_at DESC')
            .all()
        : this.db.prepare('SELECT * FROM autonomy_rules ORDER BY updated_at DESC').all()
    ) as SqlRow[];
    return rows.map((r) => this.mapAutonomyRule(r));
  }

  deleteAutonomyRule(id: string): boolean {
    const res = this.db.prepare('DELETE FROM autonomy_rules WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }

  private mapKnowledgeSource(row: SqlRow): KnowledgeSource {
    const sourceKind = String(row.source_kind ?? 'raw_snippet') as KnowledgeSourceKind;
    const rawCat = row.category ? String(row.category) : '';
    const defaultCat: KnowledgeCategory =
      sourceKind === 'local_code' || sourceKind === 'codebase_repo_or_mr' || sourceKind === 'github'
        ? 'project'
        : 'doc';
    const category: KnowledgeCategory =
      rawCat === 'project' || rawCat === 'doc' || rawCat === 'me' ? rawCat : defaultCat;
    const rawOrigin = row.origin_mode ? String(row.origin_mode) : 'manual';
    const originMode: KnowledgeOriginMode =
      rawOrigin === 'auto_doc' ||
      rawOrigin === 'auto_repo' ||
      rawOrigin === 'auto_meeting' ||
      rawOrigin === 'auto_browser' ||
      rawOrigin === 'auto_conversation'
        ? rawOrigin
        : 'manual';
    const rawScope = row.scope ? String(row.scope) : 'work';
    const scope: KnowledgeScope = rawScope === 'personal' ? 'personal' : 'work';
    const rawTrust = row.trust_tier ? String(row.trust_tier) : 'operator_curated';
    const trustTier: KnowledgeTrustTier =
      rawTrust === 'user_confirmed' ||
      rawTrust === 'operator_curated' ||
      rawTrust === 'tool_observed' ||
      rawTrust === 'agent_written' ||
      rawTrust === 'unknown' ||
      rawTrust === 'external_untrusted'
        ? rawTrust
        : 'operator_curated';
    return {
      id: String(row.id),
      slug: String(row.slug ?? ''),
      title: String(row.title ?? ''),
      source_kind: sourceKind,
      origin_input: String(row.origin_input ?? ''),
      origin_url: row.origin_url === null || row.origin_url === undefined ? null : String(row.origin_url),
      local_path: row.local_path === null || row.local_path === undefined ? null : String(row.local_path),
      summary: String(row.summary ?? ''),
      tags: safeJsonParse<string[]>(row.tags, []),
      wiki_links: safeJsonParse<string[]>(row.wiki_links, []),
      source_file_path: String(row.source_file_path ?? ''),
      tree_file_path: String(row.tree_file_path ?? ''),
      wiki_file_path: String(row.wiki_file_path ?? ''),
      node_count: Number(row.node_count ?? 0),
      ingested_via:
        row.ingested_via === 'codex_skill' ? 'codex_skill' : 'deterministic_parser',
      origin_mode: originMode,
      category,
      scope,
      trust_tier: trustTier,
      citation_count: Number(row.citation_count ?? 0),
      last_cited_at:
        row.last_cited_at === null || row.last_cited_at === undefined ? null : Number(row.last_cited_at),
      content_hash: String(row.content_hash ?? ''),
      created_at: Number(row.created_at ?? 0),
      updated_at: Number(row.updated_at ?? 0),
    };
  }

  upsertKnowledgeSource(input: KnowledgeSource): KnowledgeSource {
    return this.transaction(() => {
      const existing = this.getKnowledgeSource(input.id);
      const defaultCat: KnowledgeCategory =
        input.source_kind === 'local_code' ||
        input.source_kind === 'codebase_repo_or_mr' ||
        input.source_kind === 'github'
          ? 'project'
          : 'doc';
      const nextOriginMode: KnowledgeOriginMode =
        input.origin_mode ?? existing?.origin_mode ?? 'manual';
      const nextCategory: KnowledgeCategory =
        input.category ?? existing?.category ?? defaultCat;
      const nextScope: KnowledgeScope =
        input.scope ?? existing?.scope ?? 'work';
      const nextTrustTier: KnowledgeTrustTier =
        input.trust_tier ??
        existing?.trust_tier ??
        (nextOriginMode === 'manual' ? 'user_confirmed' : 'tool_observed');
      const nextCitations =
        input.citation_count !== undefined ? input.citation_count : (existing?.citation_count ?? 0);
      const nextLastCited =
        input.last_cited_at !== undefined ? input.last_cited_at : (existing?.last_cited_at ?? null);
      const nextHash =
        input.content_hash !== undefined ? input.content_hash : (existing?.content_hash ?? '');
      this.db
        .prepare(
          `INSERT INTO knowledge_sources (
             id, slug, title, source_kind, origin_input, origin_url, local_path,
             summary, tags, wiki_links, source_file_path, tree_file_path, wiki_file_path,
             node_count, ingested_via, origin_mode, category, scope, trust_tier,
             citation_count, last_cited_at, content_hash,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             slug = excluded.slug,
             title = excluded.title,
             source_kind = excluded.source_kind,
             origin_input = excluded.origin_input,
             origin_url = excluded.origin_url,
             local_path = excluded.local_path,
             summary = excluded.summary,
             tags = excluded.tags,
             wiki_links = excluded.wiki_links,
             source_file_path = excluded.source_file_path,
             tree_file_path = excluded.tree_file_path,
             wiki_file_path = excluded.wiki_file_path,
             node_count = excluded.node_count,
             ingested_via = excluded.ingested_via,
             origin_mode = excluded.origin_mode,
             category = excluded.category,
             scope = excluded.scope,
             trust_tier = excluded.trust_tier,
             citation_count = excluded.citation_count,
             last_cited_at = excluded.last_cited_at,
             content_hash = excluded.content_hash,
             updated_at = excluded.updated_at`,
        )
        .run(
          input.id,
          input.slug,
          input.title,
          input.source_kind,
          input.origin_input,
          input.origin_url ?? null,
          input.local_path ?? null,
          input.summary,
          JSON.stringify(input.tags ?? []),
          JSON.stringify(input.wiki_links ?? []),
          input.source_file_path,
          input.tree_file_path,
          input.wiki_file_path,
          input.node_count,
          input.ingested_via,
          nextOriginMode,
          nextCategory,
          nextScope,
          nextTrustTier,
          nextCitations,
          nextLastCited,
          nextHash,
          existing?.created_at ?? input.created_at,
          input.updated_at,
        );
      return this.getKnowledgeSource(input.id)!;
    });
  }

  incrementKnowledgeCitation(sourceIds: string[], ts: number = Date.now()): void {
    const unique = [...new Set(sourceIds.map((s) => s.trim()).filter(Boolean))];
    if (unique.length === 0) return;
    this.transaction(() => {
      const stmt = this.db.prepare(
        `UPDATE knowledge_sources
         SET citation_count = COALESCE(citation_count, 0) + 1,
             last_cited_at = ?
         WHERE id = ?`,
      );
      for (const id of unique) {
        stmt.run(ts, id);
      }
    });
  }

  getKnowledgeSource(id: string): KnowledgeSource | null {
    const row = this.db
      .prepare('SELECT * FROM knowledge_sources WHERE id = ?')
      .get(id) as SqlRow | undefined;
    return row ? this.mapKnowledgeSource(row) : null;
  }

  listKnowledgeSources(limit = 100): KnowledgeSource[] {
    const rows = this.db
      .prepare('SELECT * FROM knowledge_sources ORDER BY updated_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(500, limit))) as SqlRow[];
    return rows.map((r) => this.mapKnowledgeSource(r));
  }

  deleteKnowledgeSource(id: string): boolean {
    return this.transaction(() => {
      this.db.prepare('DELETE FROM knowledge_nodes WHERE source_id = ?').run(id);
      this.db.prepare('DELETE FROM knowledge_facts WHERE source_id = ?').run(id);
      this.db.prepare('DELETE FROM knowledge_links WHERE from_source_id = ?').run(id);
      try {
        this.db.prepare('DELETE FROM knowledge_nodes_fts WHERE source_id = ?').run(id);
      } catch {
        // ignore
      }
      const res = this.db.prepare('DELETE FROM knowledge_sources WHERE id = ?').run(id);
      return Number(res.changes ?? 0) > 0;
    });
  }

  replaceKnowledgeNodes(sourceId: string, roots: PageIndexNode[]): number {
    return this.transaction(() => {
      this.db.prepare('DELETE FROM knowledge_nodes WHERE source_id = ?').run(sourceId);
      try {
        this.db.prepare('DELETE FROM knowledge_nodes_fts WHERE source_id = ?').run(sourceId);
      } catch {
        // ignore
      }
      const stmt = this.db.prepare(
        `INSERT INTO knowledge_nodes (
           node_id, source_id, parent_node_id, title, summary, anchor, keywords, order_index
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const ftsStmt = this.db.prepare(
        `INSERT INTO knowledge_nodes_fts (
           node_id, source_id, title, summary, keywords, anchor_path
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      let order = 0;
      const insertRec = (nodes: PageIndexNode[], parentId: string | null) => {
        for (const node of nodes) {
          const curOrder = order++;
          const anchor = node.anchor ?? {};
          const keywords = node.keywords ?? [];
          stmt.run(
            node.node_id,
            sourceId,
            parentId,
            node.title,
            node.summary,
            JSON.stringify(anchor),
            JSON.stringify(keywords),
            curOrder,
          );
          try {
            ftsStmt.run(
              node.node_id,
              sourceId,
              node.title,
              node.summary,
              keywords.join(' '),
              `${anchor.file_path ?? ''} ${anchor.section ?? ''}`.trim(),
            );
          } catch {
            // ignore FTS failure
          }
          if (Array.isArray(node.children) && node.children.length > 0) {
            insertRec(node.children, node.node_id);
          }
        }
      };
      insertRec(roots, null);
      this.db
        .prepare('UPDATE knowledge_sources SET node_count = ? WHERE id = ?')
        .run(order, sourceId);
      return order;
    });
  }

  /** GBrain bi-temporal fact write: supersedes prior active fact with the same `(source_id, fact_key)` when text changes. */
  upsertKnowledgeFact(input: {
    source_id: string;
    fact_key: string;
    fact_text: string;
    trust_tier?: KnowledgeTrustTier;
    valid_from?: number;
  }): KnowledgeFact {
    return this.transaction(() => {
      const ts = input.valid_from ?? Date.now();
      const trustTier: KnowledgeTrustTier = input.trust_tier ?? 'operator_curated';
      const existing = this.db
        .prepare(
          `SELECT * FROM knowledge_facts
           WHERE source_id = ? AND fact_key = ? AND expired_at IS NULL
           ORDER BY valid_from DESC LIMIT 1`,
        )
        .get(input.source_id, input.fact_key) as SqlRow | undefined;

      if (existing && String(existing.fact_text ?? '').trim() === input.fact_text.trim()) {
        return this.mapKnowledgeFact(existing);
      }

      const newId = `kf_${randomUUID().slice(0, 12)}`;
      if (existing) {
        this.db
          .prepare('UPDATE knowledge_facts SET expired_at = ?, superseded_by = ? WHERE id = ?')
          .run(ts, newId, String(existing.id));
      }
      this.db
        .prepare(
          `INSERT INTO knowledge_facts (
             id, source_id, fact_key, fact_text, valid_from, expired_at, superseded_by, trust_tier, created_at
           ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
        )
        .run(newId, input.source_id, input.fact_key, input.fact_text.trim(), ts, trustTier, ts);
      const row = this.db.prepare('SELECT * FROM knowledge_facts WHERE id = ?').get(newId) as SqlRow;
      return this.mapKnowledgeFact(row);
    });
  }

  private mapKnowledgeFact(row: SqlRow): KnowledgeFact {
    return {
      id: String(row.id),
      source_id: String(row.source_id),
      fact_key: String(row.fact_key ?? ''),
      fact_text: String(row.fact_text ?? ''),
      valid_from: Number(row.valid_from ?? 0),
      expired_at: row.expired_at === null || row.expired_at === undefined ? null : Number(row.expired_at),
      superseded_by:
        row.superseded_by === null || row.superseded_by === undefined ? null : String(row.superseded_by),
      trust_tier: String(row.trust_tier ?? 'operator_curated') as KnowledgeTrustTier,
      created_at: Number(row.created_at ?? 0),
    };
  }

  listKnowledgeFacts(sourceId: string, opts: { includeExpired?: boolean } = {}): KnowledgeFact[] {
    const sql = opts.includeExpired
      ? 'SELECT * FROM knowledge_facts WHERE source_id = ? ORDER BY valid_from DESC LIMIT 50'
      : 'SELECT * FROM knowledge_facts WHERE source_id = ? AND expired_at IS NULL ORDER BY valid_from DESC LIMIT 50';
    const rows = this.db.prepare(sql).all(sourceId) as SqlRow[];
    return rows.map((r) => this.mapKnowledgeFact(r));
  }

  replaceKnowledgeLinks(fromSourceId: string, toSlugs: string[], ts: number = Date.now()): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM knowledge_links WHERE from_source_id = ?').run(fromSourceId);
      const stmt = this.db.prepare(
        `INSERT OR REPLACE INTO knowledge_links (from_source_id, to_slug, link_type, weight, created_at)
         VALUES (?, ?, 'wikilink', 1.0, ?)`,
      );
      for (const slug of new Set(toSlugs.map((s) => s.trim()).filter(Boolean))) {
        stmt.run(fromSourceId, slug, ts);
      }
    });
  }

  private mapKnowledgeNodeFlat(row: SqlRow): PageIndexNode {
    return {
      node_id: String(row.node_id),
      source_id: String(row.source_id),
      parent_node_id:
        row.parent_node_id === null || row.parent_node_id === undefined
          ? null
          : String(row.parent_node_id),
      title: String(row.title ?? ''),
      summary: String(row.summary ?? ''),
      anchor: safeJsonParse<KnowledgeAnchor>(row.anchor, {}),
      keywords: safeJsonParse<string[]>(row.keywords, []),
      order_index: Number(row.order_index ?? 0),
      children: [],
    };
  }

  listKnowledgeNodes(sourceId: string): PageIndexNode[] {
    const rows = this.db
      .prepare('SELECT * FROM knowledge_nodes WHERE source_id = ? ORDER BY order_index ASC')
      .all(sourceId) as SqlRow[];
    const flat = rows.map((r) => this.mapKnowledgeNodeFlat(r));
    const byId = new Map<string, PageIndexNode>();
    for (const n of flat) byId.set(n.node_id, n);
    const roots: PageIndexNode[] = [];
    for (const n of flat) {
      if (n.parent_node_id && byId.has(n.parent_node_id)) {
        byId.get(n.parent_node_id)!.children.push(n);
      } else {
        roots.push(n);
      }
    }
    return roots;
  }

  getKnowledgeNode(nodeId: string): PageIndexNode | null {
    const row = this.db
      .prepare('SELECT * FROM knowledge_nodes WHERE node_id = ?')
      .get(nodeId) as SqlRow | undefined;
    return row ? this.mapKnowledgeNodeFlat(row) : null;
  }

  countKnowledgeNodes(): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM knowledge_nodes')
      .get() as SqlRow | undefined;
    return Number(row?.cnt ?? 0);
  }

  /**
   * GBrain-inspired 3-Arm Hybrid Retrieval + RRF Fusion with Scope & Trust Isolation:
   * - Arm 1: SQLite FTS5 `bm25()` full-text ranking
   * - Arm 2: Exact `whois` / symbol / CJK phrase match
   * - Arm 3: Zero-LLM 1-hop `knowledge_links` graph expansion
   * Defaults to `scope = 'work'` so personal side-projects NEVER bleed into work answers!
   */
  searchKnowledgeNodes(
    query: string,
    limit = 12,
    opts: {
      scope?: KnowledgeScope | 'all';
      excludeSourceIds?: string[];
      includeStubs?: boolean;
    } = {},
  ): PageIndexNode[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const targetScope = opts.scope ?? 'work';
    const excludedSet = new Set((opts.excludeSourceIds ?? []).map((id) => id.trim()).filter(Boolean));

    const NOISE_STOPWORDS = new Set([
      '群聊', '飞书', '消息', '问题', '确认', '一下', '回复', '处理', '相关', '没有',
      '可以', '需要', '我们', '这个', '那个', '进行', '情况', '什么', '怎么', '如何',
      '今天', '现在', '已经', '一个', '记录', '内容', '信息', '使用', '支持', '当前',
      '系统', '说明', '要求', '方式', '方案', '人员', '时间', '收到', '好的', '谢谢',
      '帮忙', '看看', '联系', '同事', '私聊', '讨论', '大家', '这边', '那边', '不用',
      '稍后', '核实', '材料', '是否', '还是', '以及', '或者', '因为', '所以', '如果',
      'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'have', 'has',
      'will', 'can', 'not', 'but', 'all', 'you', 'your', 'get', 'set', 'new', 'use',
    ]);

    const rawTokens = new Set<string>();
    const tokens = new Set<string>();
    const asciiFtsTerms = new Set<string>();
    for (const part of q.split(/[\s,，。！？;；/|、：:()（）\[\]【】"'`<>]+/)) {
      const clean = part.trim();
      if (clean.length >= 2) {
        rawTokens.add(clean);
        if (!NOISE_STOPWORDS.has(clean)) tokens.add(clean);
      }
      for (const eng of clean.match(/[a-z][a-z0-9_.-]{1,28}/g) ?? []) {
        if (eng.length >= 2) {
          rawTokens.add(eng);
          if (!NOISE_STOPWORDS.has(eng)) {
            tokens.add(eng);
            const ftsClean = eng.replace(/[^a-z0-9_]/g, '');
            if (ftsClean.length >= 2 && !NOISE_STOPWORDS.has(ftsClean)) {
              asciiFtsTerms.add(ftsClean);
            }
          }
        }
      }
      const zhRuns = clean.match(/[\u4e00-\u9fa5]{2,}/g) ?? [];
      for (const zh of zhRuns) {
        if (zh.length <= 6) {
          rawTokens.add(zh);
          if (!NOISE_STOPWORDS.has(zh)) {
            tokens.add(zh);
            asciiFtsTerms.add(zh);
          }
        }
        for (let i = 0; i <= zh.length - 2; i++) {
          const bi = zh.slice(i, i + 2);
          rawTokens.add(bi);
          if (!NOISE_STOPWORDS.has(bi)) tokens.add(bi);
        }
      }
    }
    const tokenArr = (tokens.size > 0 ? [...tokens] : [...rawTokens]).slice(0, 32);
    if (tokenArr.length === 0) return [];
    const isLongMultiTopicQuery = tokenArr.length >= 6;

    const sourceRows = this.db
      .prepare('SELECT id, slug, title, summary, tags, scope, trust_tier FROM knowledge_sources')
      .all() as SqlRow[];
    const allowedSources = new Map<
      string,
      { slug: string; hay: string; trustWeight: number }
    >();
    const sourceIdBySlug = new Map<string, string>();
    const trustWeights: Record<string, number> = {
      user_confirmed: 1.25,
      operator_curated: 1.15,
      tool_observed: 1.0,
      agent_written: 0.95,
      unknown: 0.85,
      external_untrusted: 0.6,
    };
    const STUB_SUMMARY_RE = /(?:快照仅有一行|内容均待核实|会议结论与待办均待核实|暂未捕获到有效正文)/;
    for (const sr of sourceRows) {
      const id = String(sr.id);
      if (excludedSet.has(id)) continue;
      const srcScope = String(sr.scope ?? 'work');
      if (targetScope !== 'all' && srcScope !== targetScope) continue;
      const summaryStr = String(sr.summary ?? '');
      if (!opts.includeStubs && STUB_SUMMARY_RE.test(summaryStr)) continue;
      const slug = String(sr.slug ?? '');
      const tags = safeJsonParse<string[]>(sr.tags, []).join(' ');
      const trustWeight = trustWeights[String(sr.trust_tier ?? 'operator_curated')] ?? 1.0;
      allowedSources.set(id, {
        slug,
        hay: `${String(sr.title ?? '')} ${slug} ${summaryStr} ${tags}`.toLowerCase(),
        trustWeight,
      });
      if (slug) sourceIdBySlug.set(slug, id);
    }
    if (allowedSources.size === 0) return [];

    const RRF_K = 60;
    const rrfByNode = new Map<string, { node: PageIndexNode; score: number }>();
    const addRrf = (node: PageIndexNode, rank: number, weight = 1.0) => {
      const srcInfo = node.source_id ? allowedSources.get(node.source_id) : undefined;
      if (!srcInfo) return;
      const delta = (weight * srcInfo.trustWeight) / (RRF_K + rank);
      const cur = rrfByNode.get(node.node_id);
      if (cur) cur.score += delta;
      else rrfByNode.set(node.node_id, { node, score: delta });
    };

    // Arm 1: SQLite FTS5 bm25()
    const ftsQueryTerms = [...asciiFtsTerms]
      .filter((t) => t.length >= 2)
      .slice(0, 8)
      .map((t) => `"${t.replace(/"/g, '')}"`);
    if (ftsQueryTerms.length > 0) {
      try {
        const ftsRows = this.db
          .prepare(
            `SELECT n.*, bm25(knowledge_nodes_fts) AS rank_score
             FROM knowledge_nodes_fts
             JOIN knowledge_nodes n ON n.node_id = knowledge_nodes_fts.node_id
             WHERE knowledge_nodes_fts MATCH ?
             ORDER BY rank_score ASC
             LIMIT 40`,
          )
          .all(ftsQueryTerms.join(' OR ')) as SqlRow[];
        let rank = 1;
        for (const r of ftsRows) {
          const node = this.mapKnowledgeNodeFlat(r);
          if (node.source_id && allowedSources.has(node.source_id)) {
            const nodeText = `${node.title} ${node.summary} ${(node.keywords ?? []).join(' ')} ${node.anchor.file_path ?? ''}`.toLowerCase();
            const distinctMatches = tokenArr.filter((t) => nodeText.includes(t));
            const hasStrongToken = distinctMatches.some((t) => t.length >= 3);
            if (!isLongMultiTopicQuery || distinctMatches.length >= 2 || hasStrongToken) {
              addRrf(node, rank++, 1.2);
            }
          }
        }
      } catch {
        // Safe fallback to Arm 2 on complex punctuation queries
      }
    }

    // Arm 2: Exact whois / symbol / CJK phrase ranking (strict relevance floor)
    const rows = this.db
      .prepare('SELECT * FROM knowledge_nodes ORDER BY order_index ASC LIMIT 1200')
      .all() as SqlRow[];
    const arm2: Array<{ node: PageIndexNode; rawScore: number }> = [];
    for (const r of rows) {
      const node = this.mapKnowledgeNodeFlat(r);
      const srcInfo = node.source_id ? allowedSources.get(node.source_id) : undefined;
      if (!srcInfo) continue;
      const titleLow = node.title.toLowerCase();
      const anchorPath = `${node.anchor.file_path ?? ''} ${node.anchor.section ?? ''}`.toLowerCase();
      const nodeHay = `${titleLow} ${node.summary} ${(node.keywords ?? []).join(' ')} ${anchorPath}`.toLowerCase();
      let score = 0;
      let distinctNodeHits = 0;
      let hasExactOrSpecificHit = false;
      // Exact symbol / whois boost
      if (titleLow === q || anchorPath.includes(q)) {
        score += 10;
        hasExactOrSpecificHit = true;
      }
      for (const tok of tokenArr) {
        if (titleLow.includes(tok) || anchorPath.includes(tok)) {
          score += tok.length >= 4 ? 4 : 3;
          distinctNodeHits++;
          if (tok.length >= 3) hasExactOrSpecificHit = true;
        } else if (nodeHay.includes(tok)) {
          score += tok.length >= 4 ? 3 : 2;
          distinctNodeHits++;
          if (tok.length >= 4) hasExactOrSpecificHit = true;
        } else if (srcInfo.hay.includes(tok) && tok.length >= 3) {
          score += 1;
        }
      }
      const minThreshold = isLongMultiTopicQuery ? 4 : 2;
      if (
        score >= minThreshold &&
        (!isLongMultiTopicQuery || distinctNodeHits >= 2 || hasExactOrSpecificHit)
      ) {
        arm2.push({ node, rawScore: score });
      }
    }
    arm2.sort((a, b) => b.rawScore - a.rawScore);
    arm2.slice(0, 40).forEach((item, idx) => addRrf(item.node, idx + 1, 1.0));

    // Arm 3: Zero-LLM 1-hop `knowledge_links` graph expansion from top-3 seed sources
    const seedSourceIds = [
      ...new Set(
        [...rrfByNode.values()]
          .sort((a, b) => b.score - a.score)
          .slice(0, 6)
          .map((x) => x.node.source_id)
          .filter((x): x is string => Boolean(x)),
      ),
    ].slice(0, 3);
    if (seedSourceIds.length > 0) {
      try {
        const placeholders = seedSourceIds.map(() => '?').join(', ');
        const linkRows = this.db
          .prepare(
            `SELECT DISTINCT to_slug FROM knowledge_links WHERE from_source_id IN (${placeholders}) LIMIT 12`,
          )
          .all(...seedSourceIds) as SqlRow[];
        let graphRank = 1;
        for (const lr of linkRows) {
          const targetSrcId = sourceIdBySlug.get(String(lr.to_slug ?? ''));
          if (!targetSrcId || seedSourceIds.includes(targetSrcId) || !allowedSources.has(targetSrcId)) {
            continue;
          }
          const topNodeRow = this.db
            .prepare('SELECT * FROM knowledge_nodes WHERE source_id = ? ORDER BY order_index ASC LIMIT 1')
            .get(targetSrcId) as SqlRow | undefined;
          if (topNodeRow) {
            addRrf(this.mapKnowledgeNodeFlat(topNodeRow), graphRank++, 0.45);
          }
        }
      } catch {
        // ignore graph boost failure
      }
    }

    return [...rrfByNode.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((s) => s.node);
  }

  private mapRadarSignal(row: SqlRow): RadarSignal {
    return {
      id: Number(row.id),
      source_kind: String(row.source_kind ?? 'system') as RadarSignal['source_kind'],
      channel_key:
        row.channel_key === null || row.channel_key === undefined ? null : String(row.channel_key),
      chat_id: row.chat_id === null || row.chat_id === undefined ? null : String(row.chat_id),
      ext_msg_id:
        row.ext_msg_id === null || row.ext_msg_id === undefined ? null : String(row.ext_msg_id),
      channel_title: String(row.channel_title ?? ''),
      sender_name:
        row.sender_name === null || row.sender_name === undefined ? null : String(row.sender_name),
      preview: String(row.preview ?? ''),
      decision: String(row.decision ?? 'accepted') as RadarSignalDecision,
      reason_code: String(row.reason_code ?? ''),
      reason_human: String(row.reason_human ?? ''),
      related_session_key:
        row.related_session_key === null || row.related_session_key === undefined
          ? null
          : String(row.related_session_key),
      related_watcher_id:
        row.related_watcher_id === null || row.related_watcher_id === undefined
          ? null
          : String(row.related_watcher_id),
      related_matter_id:
        row.related_matter_id === null || row.related_matter_id === undefined
          ? null
          : String(row.related_matter_id),
      related_source_id:
        row.related_source_id === null || row.related_source_id === undefined
          ? null
          : String(row.related_source_id),
      created_at: Number(row.created_at ?? 0),
    };
  }

  recordRadarSignal(signal: RadarSignal, maxRows = 300): RadarSignal {
    return this.transaction(() => {
      const res = this.db
        .prepare(
          `INSERT INTO radar_signals (
             source_kind, channel_key, chat_id, ext_msg_id, channel_title, sender_name, preview,
             decision, reason_code, reason_human, related_session_key, related_watcher_id,
             related_matter_id, related_source_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          signal.source_kind,
          signal.channel_key ?? null,
          signal.chat_id ?? null,
          signal.ext_msg_id ?? null,
          signal.channel_title.slice(0, 80),
          signal.sender_name ? signal.sender_name.slice(0, 60) : null,
          signal.preview.slice(0, 200),
          signal.decision,
          signal.reason_code.slice(0, 80),
          signal.reason_human.slice(0, 160),
          signal.related_session_key ?? null,
          signal.related_watcher_id ?? null,
          signal.related_matter_id ?? null,
          signal.related_source_id ?? null,
          signal.created_at,
        );
      const insertedId = Number(res.lastInsertRowid ?? 0);
      const cap = Math.max(50, Math.min(1000, maxRows));
      this.db
        .prepare(
          `DELETE FROM radar_signals
           WHERE id NOT IN (
             SELECT id FROM radar_signals ORDER BY created_at DESC, id DESC LIMIT ?
           )`,
        )
        .run(cap);
      const saved = this.db
        .prepare('SELECT * FROM radar_signals WHERE id = ?')
        .get(insertedId) as SqlRow | undefined;
      return saved ? this.mapRadarSignal(saved) : { ...signal, id: insertedId };
    });
  }

  getRadarSignal(id: number): RadarSignal | null {
    const row = this.db
      .prepare('SELECT * FROM radar_signals WHERE id = ?')
      .get(id) as SqlRow | undefined;
    return row ? this.mapRadarSignal(row) : null;
  }

  findLatestRadarSignalByExtMsgId(channelKey: string, extMsgId: string): RadarSignal | null {
    if (!channelKey || !extMsgId) return null;
    const row = this.db
      .prepare(
        `SELECT * FROM radar_signals
         WHERE channel_key = ? AND ext_msg_id = ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(channelKey, extMsgId) as SqlRow | undefined;
    return row ? this.mapRadarSignal(row) : null;
  }

  updateRadarSignal(
    id: number,
    patch: Partial<
      Pick<
        RadarSignal,
        | 'decision'
        | 'reason_code'
        | 'reason_human'
        | 'related_session_key'
        | 'related_watcher_id'
        | 'related_matter_id'
        | 'related_source_id'
      >
    >,
  ): RadarSignal | null {
    const existing = this.getRadarSignal(id);
    if (!existing) return null;
    this.db
      .prepare(
        `UPDATE radar_signals
         SET decision = ?,
             reason_code = ?,
             reason_human = ?,
             related_session_key = ?,
             related_watcher_id = ?,
             related_matter_id = ?,
             related_source_id = ?
         WHERE id = ?`,
      )
      .run(
        patch.decision ?? existing.decision,
        (patch.reason_code ?? existing.reason_code).slice(0, 80),
        (patch.reason_human ?? existing.reason_human).slice(0, 160),
        patch.related_session_key !== undefined
          ? patch.related_session_key
          : (existing.related_session_key ?? null),
        patch.related_watcher_id !== undefined
          ? patch.related_watcher_id
          : (existing.related_watcher_id ?? null),
        patch.related_matter_id !== undefined
          ? patch.related_matter_id
          : (existing.related_matter_id ?? null),
        patch.related_source_id !== undefined
          ? patch.related_source_id
          : (existing.related_source_id ?? null),
        id,
      );
    return this.getRadarSignal(id);
  }

  listRadarSignals(
    opts: { decision?: RadarSignalDecision | 'all'; limit?: number; sinceMs?: number } = {},
  ): RadarSignal[] {
    const limit = Math.max(1, Math.min(300, opts.limit ?? 80));
    const since = opts.sinceMs ?? 0;
    const dec = opts.decision && opts.decision !== 'all' ? opts.decision : null;
    const rows = (
      dec
        ? this.db
            .prepare(
              `SELECT * FROM radar_signals
               WHERE decision = ? AND created_at >= ?
               ORDER BY created_at DESC, id DESC
               LIMIT ?`,
            )
            .all(dec, since, limit)
        : this.db
            .prepare(
              `SELECT * FROM radar_signals
               WHERE created_at >= ?
               ORDER BY created_at DESC, id DESC
               LIMIT ?`,
            )
            .all(since, limit)
    ) as SqlRow[];
    return rows.map((r) => this.mapRadarSignal(r));
  }

  getRadarStats(windowMinutes = 60, nowMs: number = Date.now()): RadarStats {
    const since = nowMs - Math.max(1, windowMinutes) * 60_000;
    const rows = this.db
      .prepare(
        `SELECT decision, COUNT(*) AS cnt, MAX(created_at) AS latest
         FROM radar_signals
         WHERE created_at >= ?
         GROUP BY decision`,
      )
      .all(since) as SqlRow[];
    let processingCount = 0;
    let acceptedCount = 0;
    let filteredCount = 0;
    let watcherHitCount = 0;
    let autoHandledCount = 0;
    let knowledgeLearnedCount = 0;
    let lastSignalAt: number | null = null;
    for (const r of rows) {
      const dec = String(r.decision ?? '');
      const cnt = Number(r.cnt ?? 0);
      const latest = Number(r.latest ?? 0);
      if (latest > 0 && (lastSignalAt === null || latest > lastSignalAt)) {
        lastSignalAt = latest;
      }
      if (dec === 'processing') processingCount += cnt;
      else if (dec === 'filtered') filteredCount += cnt;
      else if (dec === 'watcher_hit') watcherHitCount += cnt;
      else if (dec === 'auto_handled') autoHandledCount += cnt;
      else if (dec === 'knowledge_learned') knowledgeLearnedCount += cnt;
      else acceptedCount += cnt;
    }
    return {
      windowMinutes,
      processingCount,
      acceptedCount,
      filteredCount,
      watcherHitCount,
      autoHandledCount,
      knowledgeLearnedCount,
      lastSignalAt,
    };
  }
}
