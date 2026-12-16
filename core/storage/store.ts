import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { CardSignal, Change, Conversation, Observation, Obligation, OutboundIntent, Participant, Ref } from '../domain.ts'
import { plainText } from '../domain.ts'
import type { Gap } from '../ports.ts'
import type { CapabilityResult } from '../api-schemas.ts'
import { migrate } from './migrate.ts'
import { PersonalAgent, personalMigrations } from '../personal-agent.ts'
import { availableMessageSQL, contextMigration, MessageArchive } from './message-context.ts'
import type { EvidenceReceipt } from '../capability-evidence.ts'

import { ReplyWaits,replyWaitMigration } from './reply-waits.ts'
import { snoozeMigration } from './snoozes.ts'
import { Responsibilities,responsibilityMigration } from './responsibilities.ts'
import { ignoreRuleMigration } from '../rules/ignore-rules.ts'
import { ruleItem } from '../rules/facts.ts'

export interface Checkpoint { cursor: string | null, source_updated_at: string }
export type Recorded = Observation & { id: number, recorded_at: string }
export interface ReadScope { owner: string, project: string }
type Success = Extract<Observation, { status: 'ok' }>

const signalMigration = { id:'002-signals', dependsOn:['001-core'], sql:`
  CREATE TABLE signals(id TEXT PRIMARY KEY,kind TEXT NOT NULL,category TEXT,entity_key TEXT NOT NULL,
    data TEXT NOT NULL,occurred_at TEXT NOT NULL,recorded_at TEXT NOT NULL);
  CREATE INDEX signals_entity ON signals(entity_key);
  CREATE TABLE signal_events(signal_id TEXT NOT NULL REFERENCES signals(id),event TEXT NOT NULL REFERENCES events(id),
    PRIMARY KEY(signal_id,event));
  CREATE INDEX signals_by_event ON signal_events(event);
  CREATE TABLE personal_source_reads(id INTEGER PRIMARY KEY, owner TEXT NOT NULL, project TEXT NOT NULL,
    capability TEXT NOT NULL,entity_key TEXT NOT NULL,occurred_at TEXT NOT NULL,recorded_at TEXT NOT NULL);
  CREATE INDEX personal_read_version ON personal_source_reads(owner,project,capability,entity_key,occurred_at DESC,id DESC);` }

const evidenceMigration = {id:'014-private-evidence',dependsOn:[signalMigration.id],sql:`
  CREATE TABLE private_evidence(read_id INTEGER PRIMARY KEY REFERENCES personal_source_reads(id),
    contract TEXT NOT NULL, grant_digest TEXT NOT NULL, fields TEXT NOT NULL);`}
const discoveryMigration={id:'015-private-discovery',dependsOn:['009-watch'],sql:`
  CREATE TABLE private_discovery_members(binding TEXT NOT NULL,owner TEXT NOT NULL,project TEXT NOT NULL,entity TEXT NOT NULL,
    listed INTEGER NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(binding,owner,project,entity));`}

const discoveryHints={id:'016-discovery-hints',dependsOn:[discoveryMigration.id],sql:`
  CREATE TABLE private_discovery_hints(owner TEXT NOT NULL,binding TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(owner,binding));`}

import { BriefingStore,briefingMigration } from '../notifications/briefings.ts'
import { ChatLinks,chatLinksMigration } from './chat-links.ts'
import { chatActionsMigration } from './chat-actions-migration.ts'
import { ChatQueue, chatMigration } from './chat-intake.ts'
import { OutboundStore, outboundMigration, outboundV2Migration, policyAndChannelsMigration } from '../outbound/intents.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundEchoRegistry } from '../outbound/echo.ts'
import { SendModeStore } from '../outbound/send-mode.ts'
import { proactivityDeskMigration } from '../proactivity/engine.ts'
import { routinesAndAttentionMigration } from '../proactivity/routines.ts'
import { memoryV3Migration } from '../knowledge/claims-store.ts'
import { ensureReviewLearningsOriginSupport, livingKbMigration, SuperAgentStore, superAgentMigration } from './super-agent.ts'
import {
  durableAgentLoopMigration,
  durableRequestBootEpochMigration,
  dynamicHarnessMigration,
  ensureHarnessV4Schema,
  harnessV3FixesMigration,
} from '../harness/schema.ts'
import type { Migration } from './migrations.ts'
import { HarnessStore } from '../harness/store.ts'

export const SUPERAGENT_V4_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS summary_nodes (
    node_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    level INTEGER NOT NULL,
    parent_id TEXT,
    child_ids_json TEXT NOT NULL,
    summary_text TEXT NOT NULL,
    token_count INTEGER NOT NULL,
    metadata_json TEXT NOT NULL,
    start_seq INTEGER NOT NULL,
    end_seq INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_summary_nodes_session ON summary_nodes(session_id, level, start_seq);

  CREATE TABLE IF NOT EXISTS wakeup_queue (
    id TEXT PRIMARY KEY,
    target_session_id TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0,
    source_session_id TEXT,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    dedupe_key TEXT,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_wakeup_queue_target ON wakeup_queue(target_session_id, delivered_at, priority DESC, created_at ASC);

  CREATE TABLE IF NOT EXISTS open_loops (
    loop_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    stream TEXT,
    dedupe_key TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK (state IN ('pending_me','waiting_other','snoozed','done','ignored')),
    direction TEXT NOT NULL CHECK (direction IN ('i_owe','owed_to_me','waiting_on')),
    title TEXT NOT NULL,
    trigger_msg_ts INTEGER,
    stable_card_id TEXT,
    superseded_by_id TEXT,
    source_quote TEXT,
    stale_after_ms INTEGER,
    opened_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_open_loops_owner_state ON open_loops(owner, state, updated_at DESC);

  CREATE TABLE IF NOT EXISTS entity_links (
    loop_id TEXT NOT NULL,
    entity_key TEXT NOT NULL,
    link_kind TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (loop_id, entity_key)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS presence_current (
    owner TEXT PRIMARY KEY,
    front_app TEXT NOT NULL,
    focus TEXT NOT NULL,
    in_meeting INTEGER NOT NULL,
    mic_active INTEGER NOT NULL,
    charging INTEGER,
    locked INTEGER NOT NULL,
    idle_seconds REAL NOT NULL,
    can_notify INTEGER NOT NULL,
    source TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS attention_feedback (
    feedback_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    category TEXT NOT NULL,
    sender_id TEXT,
    app_context TEXT,
    action TEXT NOT NULL,
    positive INTEGER NOT NULL CHECK (positive IN (0,1)),
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_attention_feedback_owner ON attention_feedback(owner, category, created_at DESC);

  CREATE TABLE IF NOT EXISTS watched_research_sources (
    id TEXT PRIMARY KEY,
    source_ref TEXT NOT NULL,
    slug TEXT NOT NULL,
    title TEXT,
    tags_json TEXT NOT NULL DEFAULT '[]',
    last_hash TEXT,
    last_checked_at INTEGER,
    created_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS sync_cursors_v2 (
    connector_id TEXT NOT NULL,
    stream_key TEXT NOT NULL,
    cursor_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (connector_id, stream_key)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS kb_claim_sources (
    id TEXT PRIMARY KEY,
    claim_id TEXT NOT NULL,
    source_ref TEXT NOT NULL,
    quote TEXT,
    trust_tag TEXT NOT NULL,
    observed_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_kb_claim_sources_claim ON kb_claim_sources(claim_id, observed_at DESC);

  CREATE TABLE IF NOT EXISTS dream_watermarks (
    owner TEXT NOT NULL,
    brain TEXT NOT NULL,
    last_signal_created_at TEXT,
    last_dream_id TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner, brain)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS dream_undo_regressions (
    regression_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    brain TEXT NOT NULL,
    dream_id TEXT NOT NULL,
    question_json TEXT NOT NULL,
    tombstone_text TEXT NOT NULL,
    blocked_until TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS revoked_tokens (
    jti TEXT PRIMARY KEY,
    session_id TEXT,
    run_id TEXT,
    revoked_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_revoked_tokens_expires ON revoked_tokens(expires_at);
`

function ensureKbClaimsV4Columns(db: DatabaseSync): void {
  const hasClaims = Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'kb_claims'").get(),
  )
  if (!hasClaims) return
  const cols = new Set(db.prepare('PRAGMA table_info(kb_claims)').all().map(r => String(r.name)))
  if (!cols.has('reinforcement_count')) {
    db.exec('ALTER TABLE kb_claims ADD COLUMN reinforcement_count INTEGER NOT NULL DEFAULT 0;')
  }
  if (!cols.has('holder_id')) {
    db.exec('ALTER TABLE kb_claims ADD COLUMN holder_id TEXT;')
  }
}

function ensureLearningProposalsV4(db: DatabaseSync): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'learning_proposals'")
    .get() as { sql?: string } | undefined
  if (!row) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS learning_proposals (
        proposal_id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN (
          'send_mode_promotion','initiative_demotion','dream_owner_locked',
          'person_merge','skill_promote','disclosure_rule'
        )),
        scope_key TEXT NOT NULL,
        payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','accepted','dismissed')),
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      ) STRICT;
    `)
  } else {
    const sqlText = String(row.sql ?? '')
    if (!sqlText.includes('person_merge') || !sqlText.includes('skill_promote') || !sqlText.includes('disclosure_rule')) {
      db.exec(`
        CREATE TABLE learning_proposals_v4 (
          proposal_id TEXT PRIMARY KEY,
          owner TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN (
            'send_mode_promotion','initiative_demotion','dream_owner_locked',
            'person_merge','skill_promote','disclosure_rule'
          )),
          scope_key TEXT NOT NULL,
          payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
          status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','accepted','dismissed')),
          created_at INTEGER NOT NULL,
          resolved_at INTEGER
        ) STRICT;
        INSERT INTO learning_proposals_v4 (
          proposal_id, owner, kind, scope_key, payload_json, status, created_at, resolved_at
        )
        SELECT proposal_id, owner, kind, scope_key, payload_json, status, created_at, resolved_at
        FROM learning_proposals;
        DROP TABLE learning_proposals;
        ALTER TABLE learning_proposals_v4 RENAME TO learning_proposals;
      `)
    }
  }
  db.exec('CREATE VIEW IF NOT EXISTS proposals AS SELECT * FROM learning_proposals;')
}

export const superAgentV4Migration: Migration = {
  id: '037-superagent-v4',
  dependsOn: ['035-policy-and-channels', '036-routines-and-attention'],
  disableForeignKeys: true,
  sql: SUPERAGENT_V4_TABLES_SQL,
  run(db) {
    ensureHarnessV4Schema(db)
    ensureKbClaimsV4Columns(db)
    ensureLearningProposalsV4(db)
  },
}

export const MIGRATIONS = [
  signalMigration,
  contextMigration,
  evidenceMigration,
  discoveryMigration,
  discoveryHints,
  responsibilityMigration,
  snoozeMigration,
  replyWaitMigration,
  chatMigration,
  chatActionsMigration,
  chatLinksMigration,
  briefingMigration,
  ignoreRuleMigration,
  ...personalMigrations,
  outboundMigration,
  outboundV2Migration,
  superAgentMigration,
  proactivityDeskMigration,
  dynamicHarnessMigration,
  livingKbMigration,
  durableAgentLoopMigration,
  durableRequestBootEpochMigration,
  harnessV3FixesMigration,
  memoryV3Migration,
  policyAndChannelsMigration,
  routinesAndAttentionMigration,
  superAgentV4Migration,
] as const

export class Store {
  private db: DatabaseSync
  get rawDb(): DatabaseSync { return this.db }
  readonly briefings:BriefingStore
  readonly responsibilities: Responsibilities
  readonly personal: PersonalAgent
  readonly replies: ReplyWaits
  readonly links:ChatLinks
  readonly chats:ChatQueue
  readonly archive: MessageArchive
  readonly outbound: OutboundStore
  readonly breaker: AutoSendBreaker
  readonly echoRegistry: OutboundEchoRegistry
  readonly sendModes: SendModeStore
  readonly superAgent: SuperAgentStore
  readonly harness: HarnessStore
  constructor(path: string) {
    this.db = new DatabaseSync(path)
    try {
      migrate(this.db, MIGRATIONS)
      ensureReviewLearningsOriginSupport(this.db)
      this.briefings=new BriefingStore(this.db)
      this.personal = new PersonalAgent(this.db)
      this.responsibilities = new Responsibilities(this.db,row=>{
        this.personal.rules.apply(row.owner,ruleItem({...row.data,project:row.project,systemOfRecord:row.capability,entityType:row.type}),row.at)
      })
      this.replies = new ReplyWaits(this.db)
      this.archive = new MessageArchive(this.db)
      this.links=new ChatLinks(this.db)
      this.chats=new ChatQueue(this.db)
      this.outbound = new OutboundStore(this.db)
      this.breaker = new AutoSendBreaker(this.db)
      this.echoRegistry = new OutboundEchoRegistry(this.db)
      this.sendModes = new SendModeStore(this.db)
      this.superAgent = new SuperAgentStore(this.db)
      this.harness = new HarnessStore(this.db)
      this.personal.setConflictListener(event => {
        const entityKey = `ref:supamec/knowledge/entity/${encodeURIComponent(event.project + '/' + event.subject)}`
        if (!event.claims || event.claims.length < 2) {
          this.superAgent.markCandidateDoneByEntity(event.owner, entityKey, event.at)
          return
        }
        const values = [...new Set(event.claims.map(c => c.value))].join(' vs ')
        this.superAgent.upsertCandidate({
          owner: event.owner,
          project: event.project,
          tier: 'L3',
          sourceKind: 'knowledge_conflict',
          stream: `ref:supamec/knowledge/conversation/${encodeURIComponent(event.project)}`,
          anchor: null,
          entityKey,
          sender: null,
          template: 'knowledge_conflict',
          title: `知识约定冲突：${event.subject}（${event.project}）`,
          quote: values.slice(0, 240),
          reason: `同一主题存在 ${event.claims.length} 条相互冲突的已采信约定，仅阻塞该主题提醒，请确认保留哪一条`,
          confidence: 'medium',
          urgency: 'soon',
          dueAt: null,
          evidence: event.claims.map(c => ({ kind: 'knowledge', ref: `${c.id}@${c.revision}` })),
          occurredAt: new Date(event.at).toISOString(),
          updatedAt: event.at,
        })
      })
    } catch (error) { this.db.close(); throw error }
  }
  // A private source permanently marks this database, including across config changes and restarts.
  protectArchive() { this.db.exec('CREATE TABLE IF NOT EXISTS private_source_archive (reserved INTEGER)') }
  privateArchive() { return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='private_source_archive'").get() }
  hintDiscovery(owner:string,binding:string) {
    this.db.prepare('INSERT INTO private_discovery_hints VALUES(?,?,1) ON CONFLICT(owner,binding) DO UPDATE SET revision=revision+1').run(owner,binding)
  }
  discoveryHint(owner:string,binding:string) {
    return this.db.prepare('SELECT revision FROM private_discovery_hints WHERE owner=? AND binding=?').get(owner,binding)?.revision as number|undefined
  }
  acknowledgeDiscovery(owner:string,binding:string,revision:number) {
    this.db.prepare('DELETE FROM private_discovery_hints WHERE owner=? AND binding=? AND revision=?').run(owner,binding,revision)
  }
  close() { this.db.close() }
  transaction<T>(body: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = body(); this.db.exec('COMMIT'); return result }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  directory(alias: Ref, conversation: Conversation, at: string) {
    const canonical = conversation.ref
    this.transaction(() => {
      this.db.prepare(`INSERT INTO conversations VALUES (?, ?, ?, ?) ON CONFLICT(ref) DO UPDATE SET
        data=excluded.data, source_updated_at=excluded.source_updated_at, recorded_at=excluded.recorded_at`)
        .run(canonical, JSON.stringify(conversation), at, at)
      const map = this.db.prepare(`INSERT INTO stream_alias VALUES (?, ?, ?, ?) ON CONFLICT(alias) DO UPDATE SET
        canonical=excluded.canonical, source_updated_at=excluded.source_updated_at, recorded_at=excluded.recorded_at`)
      map.run(canonical, canonical, at, at)
      map.run(alias, canonical, at, at)
      if (alias !== canonical) this.db.prepare(`UPDATE stream_alias SET canonical=?, source_updated_at=?, recorded_at=?
        WHERE canonical=?`).run(canonical, at, at, alias)
    })
  }
  participant(person: Participant, at: string) {
    this.db.prepare(`INSERT INTO participants VALUES (?, ?, ?, ?) ON CONFLICT(ref) DO UPDATE SET
      data=excluded.data, source_updated_at=excluded.source_updated_at, recorded_at=excluded.recorded_at`)
      .run(person.ref, JSON.stringify(person), at, at)
  }
  participantName(ref: Ref): string | undefined {
    const row = this.db.prepare('SELECT data FROM participants WHERE ref=?').get(ref) as { data?: string } | undefined
    if (!row?.data) return undefined
    try {
      const parsed = JSON.parse(row.data) as { displayName?: unknown }
      if (typeof parsed.displayName === 'string' && parsed.displayName.trim()) {
        return parsed.displayName.trim()
      }
    } catch { /* ignore malformed cached participant */ }
    return undefined
  }
  canonical(ref: Ref): Ref | undefined {
    return this.db.prepare('SELECT canonical FROM stream_alias WHERE alias=?').get(ref)?.canonical as Ref | undefined
  }
  checkpoint(source: string, stream = ''): Checkpoint | undefined {
    return this.db.prepare('SELECT cursor, source_updated_at FROM cursors WHERE connector=? AND stream=?')
      .get(source, stream) as Checkpoint | undefined
  }
  accountCheckpoint(source: string, owner: Ref): string {
    return this.transaction(()=>{
      const known=this.db.prepare('SELECT storage_key FROM account_checkpoints WHERE connector=? AND session_owner=?').get(source,owner)
      if (known) return String(known.storage_key)
      const occupied=this.db.prepare(`SELECT 1 FROM account_checkpoints WHERE storage_key=?
        UNION ALL SELECT 1 FROM cursors WHERE connector=? UNION ALL SELECT 1 FROM gaps WHERE connector=? LIMIT 1`).get(source,source,source)
      // Unattributed legacy checkpoints cannot establish what a newly attached account has already seen.
      const key=occupied?'account/'+randomUUID():source
      this.db.prepare('INSERT INTO account_checkpoints VALUES(?,?,?)').run(source,owner,key)
      return key
    })
  }
  private advance(source: string, stream: string, cursor: string | undefined, watermark: string, at: string) {
    this.db.prepare(`INSERT INTO cursors VALUES (?, ?, ?, ?, ?) ON CONFLICT(connector, stream) DO UPDATE SET
      cursor=coalesce(excluded.cursor,cursors.cursor), source_updated_at=max(cursors.source_updated_at,excluded.source_updated_at),
      recorded_at=excluded.recorded_at`).run(source, stream, cursor ?? null, watermark, at)
  }
  // Called inside the page/live transaction; replayed events still acknowledge the watch cursor.
  ingest(source: string, row: Change, canonical: Ref, live: boolean, at: string, sessionOwner?: Ref,
    cursorSource = source, onFirstReceipt?: () => void, advanceStream = true) {
    const inserted = this.db.prepare(`INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING`).run(row.id, row.stream, row.kind, JSON.stringify(row),
      row.content ? plainText(row.content) : '', row.occurredAt, at)
    if (this.archive.record(source,sessionOwner,row,canonical,inserted.changes !== 0)) onFirstReceipt?.()
    if (live) {
      if (advanceStream) this.advance(cursorSource, canonical, row.cursor, row.occurredAt, at)
      this.advance(cursorSource, '', row.cursor, row.occurredAt, at)
    }
    return inserted.changes !== 0
  }
  recordCardSignal(signal: CardSignal, at: string) {
    this.db.prepare('INSERT INTO signals VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING')
      .run(signal.id,signal.kind,signal.category,signal.entityKey,JSON.stringify(signal),signal.occurredAt,at)
    this.db.prepare('INSERT INTO signal_events VALUES(?,?) ON CONFLICT DO NOTHING').run(signal.id,signal.events[0])
  }
  signalsForEvent(event: Ref): CardSignal[] {
    return this.db.prepare('SELECT s.data FROM signals s JOIN signal_events e ON s.id=e.signal_id WHERE e.event=? ORDER BY s.id')
      .all(event).map(row => JSON.parse(String(row.data)) as CardSignal)
  }
  finishPage(source: string, stream: Ref, gaps: Gap[], watermark: string, cursor: string | undefined, at: string,
    completedFrom?: string) {
    this.recordPageGaps(source, stream, gaps, watermark, at, completedFrom)
    this.advance(source, stream, cursor, watermark, at)
  }
  recordPageGaps(source: string, stream: Ref, gaps: Gap[], until: string, at: string, completedFrom?: string) {
    if (completedFrom !== undefined) {
      // A completed scan supersedes earlier reports only inside its closed window.
      const old = this.db.prepare(`DELETE FROM gaps WHERE connector=? AND stream=?
        AND occurred_at<=? AND until_at>=? RETURNING occurred_at,until_at,reason`).all(source, stream, until, completedFrom)
      for (const row of old) {
        const from = String(row.occurred_at), to = String(row.until_at), reason = String(row.reason)
        if (from < completedFrom) this.gap(source, stream,
          { from, to: new Date(Date.parse(completedFrom) - 1).toISOString(), reason }, at)
        if (to > until) this.gap(source, stream,
          { from: new Date(Date.parse(until) + 1).toISOString(), to, reason }, at)
      }
    }
    for (const gap of gaps) this.gap(source, stream, gap, at)
  }
  gapWindowsBefore(source: string, stream: Ref, before: string): { from: string, to: string }[] {
    const last = new Date(Date.parse(before) - 1).toISOString()
    const rows = this.db.prepare(`SELECT occurred_at AS "from", min(until_at, ?) AS "to" FROM gaps
      WHERE connector=? AND stream=? AND occurred_at<? ORDER BY occurred_at`)
      .all(last, source, stream, before) as { from: string, to: string }[]
    const windows: { from: string, to: string }[] = []
    for (const { from, to } of rows) {
      const previous = windows.at(-1)
      if (previous && from <= previous.to) {
        if (previous.to < to) previous.to = to
      } else {
        windows.push({ from, to })
      }
    }
    return windows
  }
  gap(source: string, stream: Ref | '', gap: Gap, at: string) {
    let { from, to } = gap
    const neighbors = this.db.prepare(`DELETE FROM gaps WHERE connector=? AND stream=? AND reason=?
      AND occurred_at<=? AND until_at>=? RETURNING occurred_at,until_at`).all(source, stream, gap.reason,
      new Date(Date.parse(to) + 1).toISOString(), new Date(Date.parse(from) - 1).toISOString())
    for (const row of neighbors) {
      if (String(row.occurred_at) < from) from = String(row.occurred_at)
      if (String(row.until_at) > to) to = String(row.until_at)
    }
    this.db.prepare('INSERT INTO gaps VALUES (?, ?, ?, ?, ?, ?)').run(source, stream, from, to, gap.reason, at)
  }
  gaps(source: string) {
    return this.db.prepare(`SELECT nullif(stream,'') AS stream, occurred_at AS "from", until_at AS "to", reason FROM gaps
      WHERE connector=? ORDER BY occurred_at, stream`).all(source).map(row => ({ from:String(row.from),to:String(row.to),reason:String(row.reason),
        stream:row.stream ? String(row.stream) as Ref : undefined }))
  }
  allGaps() {
    return this.db.prepare(`SELECT connector, nullif(stream,'') AS stream, occurred_at AS "from", until_at AS "to", reason FROM gaps
      ORDER BY occurred_at DESC, connector, stream LIMIT 200`).all().map(row => ({
        connector: String(row.connector),
        from: String(row.from),
        to: String(row.to),
        reason: String(row.reason),
        stream: row.stream ? String(row.stream) as Ref : undefined,
      }))
  }
  /**
   * Full-text search across available archived messages.
   * `events_fts` uses `tokenize='trigram'`, which returns 0 hits for 1–2 char CJK terms (e.g. "审批", "周报"),
   * so queries shorter than 3 code points automatically fall back to an escaped SQL LIKE scan.
   */
  searchEvents(
    query: string,
    opts: { stream?: Ref, author?: Ref, since?: string, until?: string, limit?: number, excludeStreams?: readonly Ref[] } = {},
  ): Change[] {
    const trimmed = query.trim()
    if (!trimmed) return []
    const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 20)))
    const canonicalStream = opts.stream ? (this.canonical(opts.stream) ?? opts.stream) : null
    const excluded = new Set(opts.excludeStreams ?? [])
    const codePoints = [...trimmed].length
    const filterSql = `e.kind='message.created' AND ${availableMessageSQL}
      AND (? IS NULL OR coalesce(a.canonical, e.stream) = ?)
      AND (? IS NULL OR json_extract(e.data,'$.author') = ?)
      AND (? IS NULL OR e.occurred_at >= ?)
      AND (? IS NULL OR e.occurred_at <= ?)`
    const filterParams = [
      canonicalStream, canonicalStream,
      opts.author ?? null, opts.author ?? null,
      opts.since ?? null, opts.since ?? null,
      opts.until ?? null, opts.until ?? null,
    ]
    const fetchLimit = excluded.size > 0 ? Math.min(200, limit * 3) : limit
    let rows: Record<string, unknown>[]
    if (codePoints >= 3) {
      const ftsExpr = `"${trimmed.replace(/"/g, '""')}"`
      try {
        rows = this.db.prepare(`
          SELECT e.data FROM events_fts f
          JOIN events e ON e.rowid = f.rowid
          LEFT JOIN stream_alias a ON a.alias = e.stream
          WHERE events_fts MATCH ? AND ${filterSql}
          ORDER BY e.occurred_at DESC, e.id DESC LIMIT ?
        `).all(ftsExpr, ...filterParams, fetchLimit)
      } catch {
        const escaped = trimmed.replace(/[\\%_]/g, ch => '\\' + ch)
        rows = this.db.prepare(`
          SELECT e.data FROM events e
          LEFT JOIN stream_alias a ON a.alias = e.stream
          WHERE e.plain_text LIKE ? ESCAPE '\\' AND ${filterSql}
          ORDER BY e.occurred_at DESC, e.id DESC LIMIT ?
        `).all(`%${escaped}%`, ...filterParams, fetchLimit)
      }
    } else {
      const escaped = trimmed.replace(/[\\%_]/g, ch => '\\' + ch)
      rows = this.db.prepare(`
        SELECT e.data FROM events e
        LEFT JOIN stream_alias a ON a.alias = e.stream
        WHERE e.plain_text LIKE ? ESCAPE '\\' AND ${filterSql}
        ORDER BY e.occurred_at DESC, e.id DESC LIMIT ?
      `).all(`%${escaped}%`, ...filterParams, fetchLimit)
    }
    const items: Change[] = []
    for (const r of rows) {
      const parsed = JSON.parse(String(r.data)) as Change
      const canon = this.canonical(parsed.stream) ?? parsed.stream
      if (excluded.has(canon) || excluded.has(parsed.stream)) continue
      items.push({ ...parsed, stream: canon })
      if (items.length >= limit) break
    }
    return items
  }
  threadContext(stream: Ref, anchor: Ref, radius = 6): { stream: Ref, focus: Ref, items: Change[] } | null {
    const canonical = this.canonical(stream) ?? stream
    const focusRow = this.db.prepare(`
      SELECT e.data, e.occurred_at FROM events e
      LEFT JOIN stream_alias a ON a.alias = e.stream
      WHERE e.id = ? AND e.kind='message.created' AND ${availableMessageSQL}
        AND coalesce(a.canonical, e.stream) = ?
    `).get(anchor, canonical)
    if (!focusRow) return null
    const focusTime = String(focusRow.occurred_at)
    const cap = Math.max(0, Math.min(30, Math.floor(radius)))
    const beforeRows = cap === 0 ? [] : this.db.prepare(`
      SELECT e.data FROM events e
      LEFT JOIN stream_alias a ON a.alias = e.stream
      WHERE coalesce(a.canonical, e.stream) = ? AND e.kind='message.created' AND ${availableMessageSQL}
        AND (e.occurred_at, e.id) < (?, ?)
      ORDER BY e.occurred_at DESC, e.id DESC LIMIT ?
    `).all(canonical, focusTime, anchor, cap).reverse()
    const afterRows = cap === 0 ? [] : this.db.prepare(`
      SELECT e.data FROM events e
      LEFT JOIN stream_alias a ON a.alias = e.stream
      WHERE coalesce(a.canonical, e.stream) = ? AND e.kind='message.created' AND ${availableMessageSQL}
        AND (e.occurred_at, e.id) > (?, ?)
      ORDER BY e.occurred_at ASC, e.id ASC LIMIT ?
    `).all(canonical, focusTime, anchor, cap)
    const items = [...beforeRows, focusRow, ...afterRows].map(r => ({
      ...(JSON.parse(String(r.data)) as Change),
      stream: canonical,
    }))
    return { stream: canonical, focus: anchor, items }
  }
  conversations() {
    const rows = this.db.prepare(`SELECT c.data, e.id, e.occurred_at, substr(e.plain_text,1,160) AS summary
      FROM conversations c JOIN stream_alias self ON self.alias=c.ref AND self.canonical=c.ref
      LEFT JOIN events e ON e.rowid=(SELECT e.rowid FROM stream_alias a JOIN events e ON e.stream=a.alias
        WHERE a.canonical=c.ref AND e.kind='message.created' AND ${availableMessageSQL} ORDER BY e.occurred_at DESC,e.id DESC LIMIT 1)
      ORDER BY e.occurred_at DESC,c.ref`).all()
    return { items: rows.map(r => ({ ...JSON.parse(String(r.data)), lastMessage: r.id ?
      { id: r.id, occurredAt: r.occurred_at, summary: r.summary } : null })) }
  }
  messages(canonical: Ref, limit: number, before?: { time: string, id: string }) {
    const rows = this.db.prepare(`SELECT e.data FROM stream_alias a JOIN events e ON e.stream=a.alias
      WHERE a.canonical=? AND e.kind='message.created' AND ${availableMessageSQL} AND (e.occurred_at,e.id) < (?,?)
      ORDER BY e.occurred_at DESC,e.id DESC LIMIT ?`)
      .all(canonical, before?.time ?? '9999-12-31T23:59:59.999Z', before?.id ?? '\uffff', limit + 1)
    const items: Change[] = rows.slice(0, limit).map(row => ({ ...JSON.parse(String(row.data)), stream: canonical }))
    return { items, next: rows.length > limit ? items.at(-1)?.id : undefined }
  }
  messageTime(id: string, canonical: Ref) {
    return this.db.prepare(`SELECT e.occurred_at FROM events e JOIN stream_alias a ON e.stream=a.alias
      WHERE e.id=? AND a.canonical=? AND e.kind='message.created'`).get(id, canonical)?.occurred_at as string | undefined
  }

  record(obs: Observation, at: string): Recorded {
    if (obs.status === 'ok') {
      const existing = this.entityRow(obs.entityKey)
      if (
        existing
        && !existing.error
        && existing.last_confirmed_at <= obs.observedAt
        && existing.observation.entityType === obs.entityType
        && isDeepStrictEqual(existing.observation.fields, obs.fields)
        && isDeepStrictEqual(existing.observation.freshness, obs.freshness)
      ) {
        this.db.prepare(`UPDATE entities SET last_confirmed_at=?, source_updated_at=?, recorded_at=? WHERE entity_key=?`)
          .run(obs.observedAt, obs.observedAt, at, obs.entityKey)
        return { ...obs, id: existing.confirmedId, recorded_at: at }
      }
    }
    const { lastInsertRowid } = this.db.prepare('INSERT INTO observations(entity_key,data,occurred_at,recorded_at) VALUES (?,?,?,?)')
      .run(obs.entityKey, JSON.stringify(obs), obs.observedAt, at)
    if (obs.status === 'ok') {
      const existing = this.entity(obs.entityKey)
      if (!existing || existing.last_confirmed_at <= obs.observedAt) {
        const changedAt = existing && isDeepStrictEqual(existing.observation.fields, obs.fields) ? existing.last_changed_at : obs.observedAt
        this.db.prepare(`INSERT INTO entities VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(entity_key) DO UPDATE SET
          confirmed_id=excluded.confirmed_id, last_confirmed_at=excluded.last_confirmed_at, last_changed_at=excluded.last_changed_at,
          source_updated_at=excluded.source_updated_at, recorded_at=excluded.recorded_at`)
          .run(obs.entityKey, lastInsertRowid, obs.observedAt, changedAt, obs.observedAt, at)
      }
    }
    return { ...obs, id: Number(lastInsertRowid), recorded_at: at }
  }
  private entityRow(key: string) {
    const r = this.db.prepare(`SELECT e.confirmed_id, e.last_changed_at, e.last_confirmed_at, o.data,
      (SELECT data FROM observations WHERE entity_key=e.entity_key ORDER BY occurred_at DESC,id DESC LIMIT 1) AS latest
      FROM entities e JOIN observations o ON o.id=e.confirmed_id WHERE e.entity_key=?`).get(key)
    if (!r) return undefined
    const latest = JSON.parse(String(r.latest)) as Observation
    return {
      confirmedId: Number(r.confirmed_id),
      observation: JSON.parse(String(r.data)) as Success,
      last_changed_at: String(r.last_changed_at),
      last_confirmed_at: String(r.last_confirmed_at),
      error: latest.status === 'error' ? latest.error : undefined,
    }
  }
  entity(key: string) {
    const r = this.entityRow(key)
    if (!r) return undefined
    return {
      observation: r.observation,
      last_changed_at: r.last_changed_at,
      last_confirmed_at: r.last_confirmed_at,
      error: r.error,
    }
  }
  // The scoped decision trace retains the permitted fields. Shared archive APIs cannot enumerate these reads.
  recordPrivateRead(scope: ReadScope, item: Observation, at: string, evidence?: EvidenceReceipt): Recorded {
    const {lastInsertRowid} = this.db.prepare(`INSERT INTO personal_source_reads
      (owner,project,capability,entity_key,occurred_at,recorded_at) VALUES(?,?,?,?,?,?)`)
      .run(scope.owner,scope.project,item.source.capability,item.entityKey,item.observedAt,at)
    if (evidence) this.db.prepare('INSERT INTO private_evidence VALUES (?,?,?,?)')
      .run(lastInsertRowid,evidence.contract,evidence.grant,JSON.stringify(evidence.fields))
    return {...item,id:Number(lastInsertRowid),recorded_at:at}
  }
  evidence(id: number) {
    const row=this.db.prepare(`SELECT r.owner,r.project,r.capability,r.entity_key,r.occurred_at,r.recorded_at,e.contract,e.grant_digest,e.fields
      FROM private_evidence e JOIN personal_source_reads r ON r.id=e.read_id WHERE e.read_id=?`).get(id)
    return row && {owner:String(row.owner),project:String(row.project),entityKey:String(row.entity_key),capability:String(row.capability),
      observedAt:Date.parse(String(row.occurred_at)),checkedAt:Date.parse(String(row.recorded_at)),grant:String(row.grant_digest),
      contract:String(row.contract),fields:JSON.parse(String(row.fields)) as EvidenceReceipt['fields']}
  }
  hasEvidence(id: number) { return !!this.db.prepare('SELECT 1 FROM private_evidence WHERE read_id=?').get(id) }
  // The caller commits membership transitions and Watch wakeups in one transaction.
  reconcileMembers(binding:string,scope:ReadScope,keys:readonly string[]) {
    const previous=this.db.prepare('SELECT entity,listed,revision FROM private_discovery_members WHERE binding=? AND owner=? AND project=?')
      .all(binding,scope.owner,scope.project)
    const old=new Map(previous.map(row=>[String(row.entity),row]))
    const listed=new Set(keys), changes:{entity:string,listed:boolean,revision:number}[]=[]
    for (const entity of new Set([...listed,...old.keys()])) {
      const entry=old.get(entity), now=listed.has(entity)
      if (entry && Boolean(entry.listed)===now) continue
      const revision=Number(entry?.revision ?? 0)+1
      this.db.prepare(`INSERT INTO private_discovery_members VALUES(?,?,?,?,?,?)
        ON CONFLICT(binding,owner,project,entity) DO UPDATE SET listed=excluded.listed,revision=excluded.revision`)
        .run(binding,scope.owner,scope.project,entity,Number(now),revision)
      changes.push({entity,listed:now,revision})
    }
    return changes
  }
  isCurrentRead(scope: ReadScope, capability: string, key: string, id: number) {
    const row = this.db.prepare(`SELECT id FROM personal_source_reads WHERE owner=? AND project=? AND capability=? AND entity_key=?
      ORDER BY occurred_at DESC,id DESC LIMIT 1`).get(scope.owner,scope.project,capability,key)
    return row?.id === id
  }
  observations(key: string): Recorded[] {
    return this.db.prepare('SELECT id, data, recorded_at FROM observations WHERE entity_key=? ORDER BY occurred_at DESC,id DESC')
      .all(key).map(r => ({ ...JSON.parse(String(r.data)), id: r.id, recorded_at: r.recorded_at }))
  }
  runResult(name: string, result: CapabilityResult, at: string) {
    this.db.prepare('INSERT INTO capability_runs(capability,query,data,occurred_at,recorded_at) VALUES (?,?,?,?,?)')
      .run(name, result.query, JSON.stringify(result), result.at, at)
  }
  capabilityStatus(name: string) {
    const rows = this.db.prepare(`SELECT r.data FROM capability_runs r JOIN (
      SELECT max(id) id FROM capability_runs WHERE capability=? GROUP BY query) last ON last.id=r.id ORDER BY r.id DESC`).all(name)
    const queries = rows.map(r => JSON.parse(String(r.data)) as CapabilityResult)
    return { name, latest: queries[0] ?? null, queries }
  }
  saveObligation(obligation: Obligation, updated: string, at: string) {
    this.transaction(() => {
      this.db.prepare(`INSERT INTO obligations VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        entity_key=excluded.entity_key, state=excluded.state, data=excluded.data,
        source_updated_at=excluded.source_updated_at, recorded_at=excluded.recorded_at`)
        .run(obligation.id, obligation.entityKey, obligation.state, JSON.stringify(obligation), updated, at)
      const history = this.db.prepare(`INSERT INTO obligation_history(obligation_id,data,occurred_at,recorded_at)
        VALUES (?,?,?,?) ON CONFLICT(obligation_id,data) DO NOTHING`)
      for (const entry of obligation.history) history.run(obligation.id, JSON.stringify(entry), entry.occurredAt, at)
    })
  }
  saveIntent(intent: OutboundIntent, at: string) {
    this.db.prepare(`INSERT INTO outbound_intents VALUES (?,?,?,?,?) ON CONFLICT(idempotency_key) DO UPDATE SET
      state=excluded.state, data=excluded.data, occurred_at=excluded.occurred_at, recorded_at=excluded.recorded_at`)
      .run(intent.idempotencyKey, intent.state, JSON.stringify(intent), intent.occurredAt, at)
  }
  ledger(today: string) {
    const groups: Record<'pending_me' | 'waiting_other' | 'done_today' | 'life', Obligation[]> =
      { pending_me: [], waiting_other: [], done_today: [], life: [] }
    for (const row of this.db.prepare("SELECT data, source_updated_at FROM obligations WHERE state IN ('done','pending_me','waiting_other') ORDER BY id").all()) {
      const item = JSON.parse(String(row.data)) as Obligation
      if (item.state === 'done' && String(row.source_updated_at) < today) continue
      if (item.category === 'life') groups.life.push(item)
      else if (item.state === 'done') groups.done_today.push(item)
      else if (item.state === 'pending_me' || item.state === 'waiting_other') groups[item.state].push(item)
    }
    return groups
  }
}
