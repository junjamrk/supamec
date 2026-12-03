import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildCjkFtsMatchQuery, segmentForCjkFts } from './cjk-fts.js';
import type {
  AnchorVerifyState,
  BrainAuthorKind,
  BrainCitation,
  BrainClaim,
  BrainClaimStatus,
  BrainCodeDecision,
  BrainEntity,
  BrainEntityKind,
  BrainEpisode,
  BrainEvidenceRecord,
  BrainMemoryOp,
  BrainOpenLoop,
  BrainSourceKind,
  BrainTrustTier,
  CodeDecisionStatus,
  OpenLoopKind,
  OpenLoopStatus,
} from './types.js';

export interface FtsSearchHit {
  docId: string;
  docKind: 'episode' | 'claim' | 'entity' | 'decision';
  title: string;
  rawText: string;
  occurredAt: number;
  score: number;
}

export interface EntityMergeProposal {
  id: string;
  entityAId: string;
  entityBId: string;
  reason: string;
  status: 'pending' | 'accepted' | 'rejected';
  createdAt: number;
}

export class BrainStore {
  readonly dbPath: string;
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  close(): void {
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS brain_source_cursors (
        source_kind TEXT PRIMARY KEY,
        cursor_value TEXT,
        last_synced_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS brain_evidence (
        id TEXT PRIMARY KEY,
        source_kind TEXT NOT NULL,
        external_id TEXT NOT NULL,
        revision TEXT NOT NULL DEFAULT 'v1',
        channel_key TEXT,
        root_id TEXT,
        author_id TEXT,
        author_name TEXT,
        author_kind TEXT NOT NULL,
        trust_tier TEXT NOT NULL,
        content TEXT NOT NULL,
        metadata_json TEXT,
        occurred_at INTEGER NOT NULL,
        ingested_at INTEGER NOT NULL,
        recalled_count INTEGER NOT NULL DEFAULT 0,
        UNIQUE(source_kind, external_id, revision)
      );
      CREATE INDEX IF NOT EXISTS idx_brain_evidence_channel ON brain_evidence(channel_key, occurred_at);
      CREATE INDEX IF NOT EXISTS idx_brain_evidence_occurred ON brain_evidence(occurred_at);

      CREATE TABLE IF NOT EXISTS brain_episodes (
        id TEXT PRIMARY KEY,
        channel_key TEXT NOT NULL,
        root_id TEXT,
        title TEXT,
        evidence_ids_json TEXT NOT NULL,
        summary_text TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER NOT NULL,
        dirty INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_brain_episodes_channel ON brain_episodes(channel_key, ended_at);
      CREATE INDEX IF NOT EXISTS idx_brain_episodes_dirty ON brain_episodes(dirty);

      CREATE TABLE IF NOT EXISTS brain_entities (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        aliases_json TEXT NOT NULL DEFAULT '[]',
        compiled_truth TEXT NOT NULL DEFAULT '',
        dirty INTEGER NOT NULL DEFAULT 1,
        page_revision INTEGER NOT NULL DEFAULT 0,
        page_hash TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_brain_entities_kind ON brain_entities(kind);

      CREATE TABLE IF NOT EXISTS brain_entity_keys (
        key_type TEXT NOT NULL,
        key_value TEXT NOT NULL,
        entity_id TEXT NOT NULL REFERENCES brain_entities(id) ON DELETE CASCADE,
        PRIMARY KEY (key_type, key_value)
      );

      CREATE TABLE IF NOT EXISTS brain_entity_merge_proposals (
        id TEXT PRIMARY KEY,
        entity_a_id TEXT NOT NULL,
        entity_b_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        UNIQUE(entity_a_id, entity_b_id)
      );

      CREATE TABLE IF NOT EXISTS brain_claims (
        id TEXT PRIMARY KEY,
        subject_id TEXT NOT NULL,
        predicate TEXT NOT NULL,
        qualifier TEXT NOT NULL DEFAULT '',
        value TEXT NOT NULL,
        holder_id TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        trust_tier TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 0.9,
        valid_from INTEGER NOT NULL,
        valid_to INTEGER,
        superseded_by TEXT,
        verify_state TEXT NOT NULL DEFAULT 'ok',
        use_count INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER,
        last_verified_at INTEGER,
        citations_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_brain_claims_slot ON brain_claims(subject_id, predicate, qualifier, status);
      CREATE INDEX IF NOT EXISTS idx_brain_claims_temporal ON brain_claims(valid_from, valid_to);

      CREATE TABLE IF NOT EXISTS brain_tombstones (
        fingerprint TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS brain_open_loops (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        channel_key TEXT NOT NULL,
        root_id TEXT,
        counterparty_id TEXT,
        counterparty_name TEXT,
        is_vip_or_boss INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL,
        quote TEXT,
        source_evidence_id TEXT,
        linked_claim_id TEXT,
        fulfillment_evidence_id TEXT,
        fulfillment_note TEXT,
        digest_only INTEGER NOT NULL DEFAULT 0,
        opened_at INTEGER NOT NULL,
        due_at INTEGER,
        closed_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_brain_loops_status ON brain_open_loops(status, due_at);
      CREATE INDEX IF NOT EXISTS idx_brain_loops_channel ON brain_open_loops(channel_key, status);

      CREATE TABLE IF NOT EXISTS brain_code_symbols (
        symbol_id TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        sha TEXT NOT NULL,
        path TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        body_hash TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_brain_code_symbols_repo_name ON brain_code_symbols(repo, name);
      CREATE INDEX IF NOT EXISTS idx_brain_code_symbols_repo_path ON brain_code_symbols(repo, path);

      CREATE TABLE IF NOT EXISTS brain_code_decisions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        status TEXT NOT NULL,
        repo TEXT NOT NULL,
        scope_paths_json TEXT NOT NULL DEFAULT '[]',
        symbol_ids_json TEXT NOT NULL DEFAULT '[]',
        implementing_mr_id TEXT,
        implemented_commit_sha TEXT,
        citations_json TEXT NOT NULL DEFAULT '[]',
        decided_by TEXT,
        decided_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_brain_decisions_repo ON brain_code_decisions(repo, status);

      CREATE TABLE IF NOT EXISTS brain_memory_ops (
        id TEXT PRIMARY KEY,
        op_type TEXT NOT NULL,
        target_kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        before_json TEXT,
        after_json TEXT,
        reason TEXT NOT NULL,
        undone INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_brain_ops_created ON brain_memory_ops(created_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS brain_fts USING fts5(
        doc_id UNINDEXED,
        doc_kind UNINDEXED,
        title UNINDEXED,
        raw_text UNINDEXED,
        occurred_at UNINDEXED,
        fts_tokens,
        tokenize = 'unicode61'
      );
    `);
  }

  // ==========================================================================
  // Source Sync Freshness Cursors (>24h stale disclosure guard)
  // ==========================================================================

  recordSourceSync(sourceKind: string, syncedAt = Date.now(), cursorValue?: string): void {
    this.db
      .prepare(
        `INSERT INTO brain_source_cursors (source_kind, cursor_value, last_synced_at)
         VALUES (?, ?, ?)
         ON CONFLICT(source_kind) DO UPDATE SET
           cursor_value = COALESCE(excluded.cursor_value, brain_source_cursors.cursor_value),
           last_synced_at = excluded.last_synced_at`,
      )
      .run(sourceKind, cursorValue ?? null, syncedAt);
  }

  getStaleSources(nowMs = Date.now(), maxAgeMs = 24 * 3600 * 1000): Array<{ sourceKind: string; lastSyncedAt: number; ageHours: number }> {
    const rows = this.db
      .prepare(`SELECT source_kind, last_synced_at FROM brain_source_cursors`)
      .all() as Array<{ source_kind: string; last_synced_at: number }>;
    const stale: Array<{ sourceKind: string; lastSyncedAt: number; ageHours: number }> = [];
    for (const r of rows) {
      const age = nowMs - r.last_synced_at;
      if (age > maxAgeMs) {
        stale.push({
          sourceKind: r.source_kind,
          lastSyncedAt: r.last_synced_at,
          ageHours: Math.round((age / 3_600_000) * 10) / 10,
        });
      }
    }
    return stale;
  }

  // ==========================================================================
  // FTS5 Indexing & Hybrid CJK Search
  // ==========================================================================

  upsertFtsDoc(doc: {
    docId: string;
    docKind: 'episode' | 'claim' | 'entity' | 'decision';
    title: string;
    rawText: string;
    occurredAt: number;
  }): void {
    this.db.prepare(`DELETE FROM brain_fts WHERE doc_id = ?`).run(doc.docId);
    const ftsTokens = segmentForCjkFts(`${doc.title} ${doc.rawText}`);
    if (!ftsTokens) return;
    this.db
      .prepare(
        `INSERT INTO brain_fts (doc_id, doc_kind, title, raw_text, occurred_at, fts_tokens)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(doc.docId, doc.docKind, doc.title, doc.rawText, doc.occurredAt, ftsTokens);
  }

  removeFtsDoc(docId: string): void {
    this.db.prepare(`DELETE FROM brain_fts WHERE doc_id = ?`).run(docId);
  }

  searchFts(
    query: string,
    opts: { limit?: number; docKinds?: Array<'episode' | 'claim' | 'entity' | 'decision'> } = {},
  ): FtsSearchHit[] {
    const matchExpr = buildCjkFtsMatchQuery(query, 'OR');
    if (!matchExpr) return [];
    const limit = opts.limit ?? 20;
    const rows = this.db
      .prepare(
        `SELECT doc_id, doc_kind, title, raw_text, occurred_at, bm25(brain_fts) AS rank
         FROM brain_fts
         WHERE brain_fts MATCH ?
         ORDER BY rank ASC
         LIMIT ?`,
      )
      .all(matchExpr, limit * 2) as Array<{
      doc_id: string;
      doc_kind: 'episode' | 'claim' | 'entity' | 'decision';
      title: string;
      raw_text: string;
      occurred_at: number;
      rank: number;
    }>;

    const allowed = opts.docKinds ? new Set(opts.docKinds) : null;
    return rows
      .filter((r) => !allowed || allowed.has(r.doc_kind))
      .slice(0, limit)
      .map((r) => ({
        docId: r.doc_id,
        docKind: r.doc_kind,
        title: r.title,
        rawText: r.raw_text,
        occurredAt: Number(r.occurred_at),
        score: Math.abs(Number(r.rank || 0)) || 1,
      }));
  }

  // ==========================================================================
  // Evidence & Episodes
  // ==========================================================================

  ingestEvidence(input: {
    id?: string;
    sourceKind: BrainSourceKind;
    externalId: string;
    revision?: string;
    channelKey?: string;
    rootId?: string;
    authorId?: string;
    authorName?: string;
    authorKind: BrainAuthorKind;
    trustTier: BrainTrustTier;
    content: string;
    metadata?: Record<string, unknown>;
    occurredAt: number;
    ingestedAt?: number;
    groupIntoEpisode?: boolean;
  }): BrainEvidenceRecord {
    const revision = input.revision ?? 'v1';
    const existing = this.db
      .prepare(
        `SELECT * FROM brain_evidence WHERE source_kind = ? AND external_id = ? AND revision = ?`,
      )
      .get(input.sourceKind, input.externalId, revision) as Record<string, unknown> | undefined;

    if (existing) {
      return this.mapEvidenceRow(existing);
    }

    const id = input.id ?? `ev_${randomUUID().slice(0, 12)}`;
    const ingestedAt = input.ingestedAt ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO brain_evidence (
          id, source_kind, external_id, revision, channel_key, root_id,
          author_id, author_name, author_kind, trust_tier, content, metadata_json,
          occurred_at, ingested_at, recalled_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      )
      .run(
        id,
        input.sourceKind,
        input.externalId,
        revision,
        input.channelKey ?? null,
        input.rootId ?? null,
        input.authorId ?? null,
        input.authorName ?? null,
        input.authorKind,
        input.trustTier,
        input.content,
        input.metadata ? JSON.stringify(input.metadata) : null,
        input.occurredAt,
        ingestedAt,
      );

    const record: BrainEvidenceRecord = {
      id,
      sourceKind: input.sourceKind,
      externalId: input.externalId,
      revision,
      channelKey: input.channelKey,
      rootId: input.rootId,
      authorId: input.authorId,
      authorName: input.authorName,
      authorKind: input.authorKind,
      trustTier: input.trustTier,
      content: input.content,
      metadata: input.metadata,
      occurredAt: input.occurredAt,
      ingestedAt,
      recalledCount: 0,
    };

    if (input.groupIntoEpisode !== false && input.channelKey) {
      this.attachEvidenceToEpisode(record);
    }

    return record;
  }

  getEvidence(id: string): BrainEvidenceRecord | null {
    const row = this.db.prepare(`SELECT * FROM brain_evidence WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapEvidenceRow(row) : null;
  }

  listEvidence(opts: { channelKey?: string; limit?: number } = {}): BrainEvidenceRecord[] {
    const limit = opts.limit ?? 200;
    const rows = opts.channelKey
      ? (this.db
          .prepare(`SELECT * FROM brain_evidence WHERE channel_key = ? ORDER BY occurred_at ASC LIMIT ?`)
          .all(opts.channelKey, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(`SELECT * FROM brain_evidence ORDER BY occurred_at ASC LIMIT ?`)
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapEvidenceRow(r));
  }

  markEvidenceRecalled(ids: string[]): void {
    const stmt = this.db.prepare(
      `UPDATE brain_evidence SET recalled_count = recalled_count + 1 WHERE id = ?`,
    );
    for (const id of ids) {
      stmt.run(id);
    }
  }

  /**
   * Segments chat/doc/MR evidence into coherent Episodes (`root_id` thread OR 20-minute window).
   */
  private attachEvidenceToEpisode(ev: BrainEvidenceRecord): BrainEpisode {
    const channelKey = ev.channelKey!;
    let existingRow: Record<string, unknown> | undefined;

    if (ev.rootId) {
      existingRow = this.db
        .prepare(`SELECT * FROM brain_episodes WHERE channel_key = ? AND root_id = ? LIMIT 1`)
        .get(channelKey, ev.rootId) as Record<string, unknown> | undefined;
    } else {
      const gapMs = 20 * 60 * 1000;
      existingRow = this.db
        .prepare(
          `SELECT * FROM brain_episodes
           WHERE channel_key = ? AND root_id IS NULL AND ABS(? - ended_at) <= ?
           ORDER BY ended_at DESC LIMIT 1`,
        )
        .get(channelKey, ev.occurredAt, gapMs) as Record<string, unknown> | undefined;
    }

    const line = `[${new Date(ev.occurredAt).toISOString().slice(0, 16).replace('T', ' ')}] ${
      ev.authorName || ev.authorId || ev.authorKind
    }: ${ev.content}`;

    if (existingRow) {
      const ep = this.mapEpisodeRow(existingRow);
      const nextIds = ep.evidenceIds.includes(ev.id) ? ep.evidenceIds : [...ep.evidenceIds, ev.id];
      const nextText = `${ep.summaryText}\n${line}`;
      const startedAt = Math.min(ep.startedAt, ev.occurredAt);
      const endedAt = Math.max(ep.endedAt, ev.occurredAt);
      this.db
        .prepare(
          `UPDATE brain_episodes
           SET evidence_ids_json = ?, summary_text = ?, started_at = ?, ended_at = ?, dirty = 1
           WHERE id = ?`,
        )
        .run(JSON.stringify(nextIds), nextText, startedAt, endedAt, ep.id);
      this.upsertFtsDoc({
        docId: ep.id,
        docKind: 'episode',
        title: ep.title ?? channelKey,
        rawText: nextText,
        occurredAt: endedAt,
      });
      return { ...ep, evidenceIds: nextIds, summaryText: nextText, startedAt, endedAt, dirty: true };
    }

    const id = `ep_${randomUUID().slice(0, 12)}`;
    const title = ev.rootId ? `${channelKey}#${ev.rootId}` : channelKey;
    this.db
      .prepare(
        `INSERT INTO brain_episodes (
          id, channel_key, root_id, title, evidence_ids_json, summary_text, started_at, ended_at, dirty
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(id, channelKey, ev.rootId ?? null, title, JSON.stringify([ev.id]), line, ev.occurredAt, ev.occurredAt);

    this.upsertFtsDoc({
      docId: id,
      docKind: 'episode',
      title,
      rawText: line,
      occurredAt: ev.occurredAt,
    });

    return {
      id,
      channelKey,
      rootId: ev.rootId,
      title,
      evidenceIds: [ev.id],
      summaryText: line,
      startedAt: ev.occurredAt,
      endedAt: ev.occurredAt,
      dirty: true,
    };
  }

  getEpisode(id: string): BrainEpisode | null {
    const row = this.db.prepare(`SELECT * FROM brain_episodes WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapEpisodeRow(row) : null;
  }

  listDirtyEpisodes(limit = 50): BrainEpisode[] {
    const rows = this.db
      .prepare(`SELECT * FROM brain_episodes WHERE dirty = 1 ORDER BY ended_at ASC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapEpisodeRow(r));
  }

  markEpisodeClean(id: string): void {
    this.db.prepare(`UPDATE brain_episodes SET dirty = 0 WHERE id = ?`).run(id);
  }

  // ==========================================================================
  // Entity Resolution (Exact Keys ONLY; People NEVER Auto-Merge!)
  // ==========================================================================

  /**
   * Resolves or creates an Entity.
   * CRITICAL INVARIANT (`research-memory-agents.md` §4.4):
   * - Exact strong keys (`open_id`, `email`, `repo`, `module_id`) resolve deterministically.
   * - Two `person` entities sharing the same `displayName` with DIFFERENT `open_id`s are
   *   NEVER auto-merged; instead a `brain_entity_merge_proposals` candidate is recorded!
   */
  resolveOrCreateEntity(input: {
    id?: string;
    kind: BrainEntityKind;
    displayName: string;
    slug?: string;
    exactKeys?: Array<{ keyType: string; keyValue: string }>;
    aliases?: string[];
    nowMs?: number;
  }): BrainEntity {
    const now = input.nowMs ?? Date.now();
    const keys = (input.exactKeys ?? []).filter((k) => k.keyType && k.keyValue.trim());

    // 1. Exact key lookup
    for (const k of keys) {
      const hit = this.db
        .prepare(`SELECT entity_id FROM brain_entity_keys WHERE key_type = ? AND key_value = ?`)
        .get(k.keyType.toLowerCase(), k.keyValue.trim().toLowerCase()) as
        | { entity_id: string }
        | undefined;
      if (hit) {
        const entity = this.getEntity(hit.entity_id);
        if (entity) {
          this.bindEntityKeys(entity.id, keys);
          return entity;
        }
      }
    }

    // 2. Non-person entities can match by canonical slug; `person` NEVER auto-merges by name alone!
    const baseSlug =
      input.slug?.trim() ||
      `${input.kind}-${input.displayName
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
        .replace(/^-+|-+$/g, '') || randomUUID().slice(0, 8)}`;

    if (input.kind !== 'person') {
      const bySlug = this.getEntityBySlug(baseSlug);
      if (bySlug) {
        this.bindEntityKeys(bySlug.id, keys);
        return bySlug;
      }
    } else {
      // Check if another person already has the exact same display name -> propose merge, DO NOT merge!
      const sameNameRows = this.db
        .prepare(`SELECT * FROM brain_entities WHERE kind = 'person' AND display_name = ?`)
        .all(input.displayName.trim()) as Array<Record<string, unknown>>;
      if (sameNameRows.length > 0 && keys.length === 0) {
        // Without a conflicting strong key, only return if there's uniquely 1 and caller explicitly asked by slug
        if (input.slug) {
          const exactSlug = this.getEntityBySlug(input.slug);
          if (exactSlug) return exactSlug;
        }
      }
      // Ensure unique slug for distinct person
      let uniqueSlug = baseSlug;
      let suffix = 2;
      while (this.getEntityBySlug(uniqueSlug)) {
        uniqueSlug = `${baseSlug}-${suffix++}`;
      }
      const id = input.id ?? `ent_${randomUUID().slice(0, 12)}`;
      const aliases = [...new Set([input.displayName.trim(), ...(input.aliases ?? [])])];
      this.db
        .prepare(
          `INSERT INTO brain_entities (
            id, kind, slug, display_name, aliases_json, compiled_truth, dirty, page_revision, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, '', 1, 0, ?, ?)`,
        )
        .run(id, input.kind, uniqueSlug, input.displayName.trim(), JSON.stringify(aliases), now, now);
      this.bindEntityKeys(id, keys);

      // Record merge proposal if another person shares the same display name
      for (const other of sameNameRows) {
        const otherId = String(other.id);
        this.proposeEntityMerge(
          otherId,
          id,
          `同名人物「${input.displayName.trim()}」拥有不同身份键或尚未绑定相同 open_id，需人工确认是否为同一人`,
          now,
        );
      }

      const created = this.getEntity(id)!;
      this.indexEntityFts(created);
      return created;
    }

    const id = input.id ?? `ent_${randomUUID().slice(0, 12)}`;
    const aliases = [...new Set([input.displayName.trim(), ...(input.aliases ?? [])])];
    this.db
      .prepare(
        `INSERT INTO brain_entities (
          id, kind, slug, display_name, aliases_json, compiled_truth, dirty, page_revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, '', 1, 0, ?, ?)`,
      )
      .run(id, input.kind, baseSlug, input.displayName.trim(), JSON.stringify(aliases), now, now);
    this.bindEntityKeys(id, keys);
    const created = this.getEntity(id)!;
    this.indexEntityFts(created);
    return created;
  }

  private bindEntityKeys(entityId: string, keys: Array<{ keyType: string; keyValue: string }>): void {
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO brain_entity_keys (key_type, key_value, entity_id) VALUES (?, ?, ?)`,
    );
    for (const k of keys) {
      stmt.run(k.keyType.toLowerCase(), k.keyValue.trim().toLowerCase(), entityId);
    }
  }

  proposeEntityMerge(entityAId: string, entityBId: string, reason: string, nowMs = Date.now()): void {
    if (entityAId === entityBId) return;
    const [a, b] = [entityAId, entityBId].sort() as [string, string];
    this.db
      .prepare(
        `INSERT OR IGNORE INTO brain_entity_merge_proposals (id, entity_a_id, entity_b_id, reason, status, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?)`,
      )
      .run(`mp_${randomUUID().slice(0, 10)}`, a, b, reason, nowMs);
  }

  listEntityMergeProposals(status: 'pending' | 'accepted' | 'rejected' = 'pending'): EntityMergeProposal[] {
    const rows = this.db
      .prepare(`SELECT * FROM brain_entity_merge_proposals WHERE status = ? ORDER BY created_at DESC`)
      .all(status) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      entityAId: String(r.entity_a_id),
      entityBId: String(r.entity_b_id),
      reason: String(r.reason),
      status: r.status as 'pending' | 'accepted' | 'rejected',
      createdAt: Number(r.created_at),
    }));
  }

  getEntity(id: string): BrainEntity | null {
    const row = this.db.prepare(`SELECT * FROM brain_entities WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapEntityRow(row) : null;
  }

  getEntityBySlug(slug: string): BrainEntity | null {
    const row = this.db.prepare(`SELECT * FROM brain_entities WHERE slug = ?`).get(slug) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapEntityRow(row) : null;
  }

  findEntityByExactKey(keyType: string, keyValue: string): BrainEntity | null {
    const hit = this.db
      .prepare(`SELECT entity_id FROM brain_entity_keys WHERE key_type = ? AND key_value = ?`)
      .get(keyType.toLowerCase(), keyValue.trim().toLowerCase()) as
      | { entity_id: string }
      | undefined;
    return hit ? this.getEntity(hit.entity_id) : null;
  }

  listEntities(kind?: BrainEntityKind): BrainEntity[] {
    const rows = kind
      ? (this.db
          .prepare(`SELECT * FROM brain_entities WHERE kind = ? ORDER BY updated_at DESC`)
          .all(kind) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(`SELECT * FROM brain_entities ORDER BY updated_at DESC`)
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapEntityRow(r));
  }

  updateEntityCompiledTruth(
    entityId: string,
    compiledTruth: string,
    opts: { expectedRevision?: number; pageHash?: string; dirty?: boolean; nowMs?: number } = {},
  ): boolean {
    const cur = this.getEntity(entityId);
    if (!cur) return false;
    if (opts.expectedRevision !== undefined && cur.pageRevision !== opts.expectedRevision) {
      return false;
    }
    const now = opts.nowMs ?? Date.now();
    const nextRev = cur.pageRevision + 1;
    this.db
      .prepare(
        `UPDATE brain_entities
         SET compiled_truth = ?, dirty = ?, page_revision = ?, page_hash = COALESCE(?, page_hash), updated_at = ?
         WHERE id = ?`,
      )
      .run(compiledTruth, opts.dirty ? 1 : 0, nextRev, opts.pageHash ?? null, now, entityId);
    const updated = this.getEntity(entityId)!;
    this.indexEntityFts(updated);
    return true;
  }

  markEntityDirty(entityId: string, nowMs = Date.now()): void {
    this.db
      .prepare(`UPDATE brain_entities SET dirty = 1, updated_at = ? WHERE id = ?`)
      .run(nowMs, entityId);
  }

  private indexEntityFts(entity: BrainEntity): void {
    this.upsertFtsDoc({
      docId: entity.id,
      docKind: 'entity',
      title: entity.displayName,
      rawText: `${entity.displayName} ${entity.aliases.join(' ')} ${entity.compiledTruth}`,
      occurredAt: entity.updatedAt,
    });
  }

  // ==========================================================================
  // Claims & Tombstones
  // ==========================================================================

  claimFingerprint(subjectId: string, predicate: string, qualifier: string, value: string): string {
    return `${subjectId}|${predicate.toLowerCase()}|${qualifier.toLowerCase()}|${value.trim().toLowerCase()}`;
  }

  isTombstoned(subjectId: string, predicate: string, qualifier: string, value: string): boolean {
    const fp = this.claimFingerprint(subjectId, predicate, qualifier, value);
    const row = this.db.prepare(`SELECT 1 FROM brain_tombstones WHERE fingerprint = ?`).get(fp);
    return Boolean(row);
  }

  addTombstone(subjectId: string, predicate: string, qualifier: string, value: string, reason: string, nowMs = Date.now()): void {
    const fp = this.claimFingerprint(subjectId, predicate, qualifier, value);
    this.db
      .prepare(`INSERT OR REPLACE INTO brain_tombstones (fingerprint, reason, created_at) VALUES (?, ?, ?)`)
      .run(fp, reason, nowMs);
  }

  insertClaim(claim: BrainClaim): void {
    this.db
      .prepare(
        `INSERT INTO brain_claims (
          id, subject_id, predicate, qualifier, value, holder_id, status, trust_tier,
          confidence, valid_from, valid_to, superseded_by, verify_state,
          use_count, last_used_at, last_verified_at, citations_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        claim.id,
        claim.subjectId,
        claim.predicate,
        claim.qualifier,
        claim.value,
        claim.holderId ?? null,
        claim.status,
        claim.trustTier,
        claim.confidence,
        claim.validFrom,
        claim.validTo,
        claim.supersededBy,
        claim.verifyState,
        claim.useCount,
        claim.lastUsedAt,
        claim.lastVerifiedAt,
        JSON.stringify(claim.citations),
        claim.createdAt,
        claim.updatedAt,
      );
    this.indexClaimFts(claim);
    this.markEntityDirty(claim.subjectId, claim.updatedAt);
  }

  updateClaim(
    id: string,
    patch: Partial<
      Pick<
        BrainClaim,
        | 'value'
        | 'status'
        | 'trustTier'
        | 'confidence'
        | 'validFrom'
        | 'validTo'
        | 'supersededBy'
        | 'verifyState'
        | 'useCount'
        | 'lastUsedAt'
        | 'lastVerifiedAt'
        | 'citations'
        | 'updatedAt'
      >
    >,
  ): BrainClaim | null {
    const cur = this.getClaim(id);
    if (!cur) return null;
    const next: BrainClaim = {
      ...cur,
      ...patch,
      updatedAt: patch.updatedAt ?? Date.now(),
    };
    this.db
      .prepare(
        `UPDATE brain_claims SET
          value = ?, status = ?, trust_tier = ?, confidence = ?,
          valid_from = ?, valid_to = ?, superseded_by = ?, verify_state = ?,
          use_count = ?, last_used_at = ?, last_verified_at = ?, citations_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        next.value,
        next.status,
        next.trustTier,
        next.confidence,
        next.validFrom,
        next.validTo,
        next.supersededBy,
        next.verifyState,
        next.useCount,
        next.lastUsedAt,
        next.lastVerifiedAt,
        JSON.stringify(next.citations),
        next.updatedAt,
        id,
      );
    if (next.status === 'withdrawn') {
      this.removeFtsDoc(id);
    } else {
      this.indexClaimFts(next);
    }
    this.markEntityDirty(next.subjectId, next.updatedAt);
    return next;
  }

  getClaim(id: string): BrainClaim | null {
    const row = this.db.prepare(`SELECT * FROM brain_claims WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapClaimRow(row) : null;
  }

  listClaimsForSlot(
    subjectId: string,
    predicate: string,
    qualifier = '',
    includeInactive = false,
  ): BrainClaim[] {
    const rows = includeInactive
      ? (this.db
          .prepare(
            `SELECT * FROM brain_claims
             WHERE subject_id = ? AND predicate = ? AND qualifier = ?
             ORDER BY valid_from DESC`,
          )
          .all(subjectId, predicate, qualifier) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            `SELECT * FROM brain_claims
             WHERE subject_id = ? AND predicate = ? AND qualifier = ?
               AND status IN ('active', 'contested')
             ORDER BY valid_from DESC`,
          )
          .all(subjectId, predicate, qualifier) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapClaimRow(r));
  }

  /**
   * Bi-temporal `as-of` query (`research-memory-agents.md` §4.3: valid range boosts as-of accuracy 0.228 -> 1.000!).
   */
  listClaimsForEntity(
    subjectId: string,
    opts: { asOfMs?: number; includeContested?: boolean; includeHistory?: boolean } = {},
  ): BrainClaim[] {
    const rows = this.db
      .prepare(`SELECT * FROM brain_claims WHERE subject_id = ? ORDER BY valid_from DESC`)
      .all(subjectId) as Array<Record<string, unknown>>;
    const all = rows.map((r) => this.mapClaimRow(r)).filter((c) => c.status !== 'withdrawn');

    if (opts.includeHistory) return all;

    if (opts.asOfMs !== undefined) {
      const t = opts.asOfMs;
      return all.filter((c) => c.validFrom <= t && (c.validTo === null || c.validTo > t));
    }

    return all.filter((c) =>
      opts.includeContested !== false
        ? c.status === 'active' || c.status === 'contested'
        : c.status === 'active',
    );
  }

  listAllClaims(opts: { asOfMs?: number; includeSuperseded?: boolean } = {}): BrainClaim[] {
    const rows = this.db
      .prepare(`SELECT * FROM brain_claims WHERE status != 'withdrawn' ORDER BY valid_from DESC`)
      .all() as Array<Record<string, unknown>>;
    const all = rows.map((r) => this.mapClaimRow(r));
    if (opts.asOfMs !== undefined) {
      const t = opts.asOfMs;
      return all.filter((c) => c.validFrom <= t && (c.validTo === null || c.validTo > t));
    }
    if (opts.includeSuperseded) return all;
    return all.filter((c) => c.status === 'active' || c.status === 'contested');
  }

  private indexClaimFts(claim: BrainClaim): void {
    const ent = this.getEntity(claim.subjectId);
    const subjectName = ent?.displayName ?? claim.subjectId;
    const quotes = claim.citations
      .map((c) => (c.kind === 'discourse' ? c.anchor.quote : `${c.anchor.path} ${c.anchor.symbolId ?? ''}`))
      .join(' ');
    this.upsertFtsDoc({
      docId: claim.id,
      docKind: 'claim',
      title: `${subjectName} · ${claim.predicate}`,
      rawText: `${subjectName} ${claim.predicate} ${claim.qualifier} ${claim.value} ${quotes}`,
      occurredAt: claim.validFrom,
    });
  }

  // ==========================================================================
  // Open Loops (Commitment Ledger)
  // ==========================================================================

  upsertOpenLoop(loop: BrainOpenLoop): BrainOpenLoop {
    this.db
      .prepare(
        `INSERT INTO brain_open_loops (
          id, kind, status, channel_key, root_id, counterparty_id, counterparty_name,
          is_vip_or_boss, summary, quote, source_evidence_id, linked_claim_id,
          fulfillment_evidence_id, fulfillment_note, digest_only,
          opened_at, due_at, closed_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          summary = excluded.summary,
          quote = COALESCE(excluded.quote, brain_open_loops.quote),
          fulfillment_evidence_id = COALESCE(excluded.fulfillment_evidence_id, brain_open_loops.fulfillment_evidence_id),
          fulfillment_note = COALESCE(excluded.fulfillment_note, brain_open_loops.fulfillment_note),
          due_at = COALESCE(excluded.due_at, brain_open_loops.due_at),
          closed_at = excluded.closed_at,
          updated_at = excluded.updated_at`,
      )
      .run(
        loop.id,
        loop.kind,
        loop.status,
        loop.channelKey,
        loop.rootId ?? null,
        loop.counterpartyId ?? null,
        loop.counterpartyName ?? null,
        loop.isVipOrBoss ? 1 : 0,
        loop.summary,
        loop.quote ?? null,
        loop.sourceEvidenceId ?? null,
        loop.linkedClaimId ?? null,
        loop.fulfillmentEvidenceId ?? null,
        loop.fulfillmentNote ?? null,
        loop.digestOnly ? 1 : 0,
        loop.openedAt,
        loop.dueAt,
        loop.closedAt,
        loop.updatedAt,
      );
    return this.getOpenLoop(loop.id)!;
  }

  getOpenLoop(id: string): BrainOpenLoop | null {
    const row = this.db.prepare(`SELECT * FROM brain_open_loops WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapLoopRow(row) : null;
  }

  listOpenLoops(opts: {
    statuses?: OpenLoopStatus[];
    channelKey?: string;
    counterpartyId?: string;
    includeDigestOnly?: boolean;
  } = {}): BrainOpenLoop[] {
    const statuses = opts.statuses ?? ['open', 'fulfilled_proposed'];
    const placeholders = statuses.map(() => '?').join(', ');
    let sql = `SELECT * FROM brain_open_loops WHERE status IN (${placeholders})`;
    const params: Array<string | number> = [...statuses];
    if (opts.channelKey) {
      sql += ` AND channel_key = ?`;
      params.push(opts.channelKey);
    }
    if (opts.counterpartyId) {
      sql += ` AND counterparty_id = ?`;
      params.push(opts.counterpartyId);
    }
    if (opts.includeDigestOnly === false) {
      sql += ` AND digest_only = 0`;
    }
    sql += ` ORDER BY CASE WHEN due_at IS NULL THEN 1 ELSE 0 END ASC, due_at ASC, opened_at ASC`;
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapLoopRow(r));
  }

  // ==========================================================================
  // Code Symbols & Code Decisions
  // ==========================================================================

  clearCodeSymbolsForRepo(repo: string): void {
    this.db.prepare(`DELETE FROM brain_code_symbols WHERE repo = ?`).run(repo);
  }

  upsertCodeSymbol(sym: {
    symbolId: string;
    repo: string;
    sha: string;
    path: string;
    name: string;
    kind: string;
    startLine: number;
    endLine: number;
    bodyHash: string;
    updatedAt?: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO brain_code_symbols (
          symbol_id, repo, sha, path, name, kind, start_line, end_line, body_hash, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(symbol_id) DO UPDATE SET
          sha = excluded.sha,
          path = excluded.path,
          start_line = excluded.start_line,
          end_line = excluded.end_line,
          body_hash = excluded.body_hash,
          updated_at = excluded.updated_at`,
      )
      .run(
        sym.symbolId,
        sym.repo,
        sym.sha,
        sym.path,
        sym.name,
        sym.kind,
        sym.startLine,
        sym.endLine,
        sym.bodyHash,
        sym.updatedAt ?? Date.now(),
      );
  }

  findCodeSymbols(repo: string, nameOrSymbolId: string): Array<{
    symbolId: string;
    repo: string;
    sha: string;
    path: string;
    name: string;
    kind: string;
    startLine: number;
    endLine: number;
    bodyHash: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT * FROM brain_code_symbols
         WHERE repo = ? AND (symbol_id = ? OR name = ?)`,
      )
      .all(repo, nameOrSymbolId, nameOrSymbolId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      symbolId: String(r.symbol_id),
      repo: String(r.repo),
      sha: String(r.sha),
      path: String(r.path),
      name: String(r.name),
      kind: String(r.kind),
      startLine: Number(r.start_line),
      endLine: Number(r.end_line),
      bodyHash: String(r.body_hash),
    }));
  }

  upsertCodeDecision(decision: BrainCodeDecision): void {
    this.db
      .prepare(
        `INSERT INTO brain_code_decisions (
          id, title, summary, status, repo, scope_paths_json, symbol_ids_json,
          implementing_mr_id, implemented_commit_sha, citations_json,
          decided_by, decided_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          summary = excluded.summary,
          status = excluded.status,
          scope_paths_json = excluded.scope_paths_json,
          symbol_ids_json = excluded.symbol_ids_json,
          implementing_mr_id = COALESCE(excluded.implementing_mr_id, brain_code_decisions.implementing_mr_id),
          implemented_commit_sha = COALESCE(excluded.implemented_commit_sha, brain_code_decisions.implemented_commit_sha),
          citations_json = excluded.citations_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        decision.id,
        decision.title,
        decision.summary,
        decision.status,
        decision.repo,
        JSON.stringify(decision.scopePaths),
        JSON.stringify(decision.symbolIds),
        decision.implementingMrId ?? null,
        decision.implementedCommitSha ?? null,
        JSON.stringify(decision.citations),
        decision.decidedBy ?? null,
        decision.decidedAt,
        decision.updatedAt,
      );

    this.upsertFtsDoc({
      docId: decision.id,
      docKind: 'decision',
      title: decision.title,
      rawText: `${decision.title} ${decision.summary} ${decision.repo} ${decision.scopePaths.join(' ')} ${decision.symbolIds.join(' ')}`,
      occurredAt: decision.decidedAt,
    });
  }

  getCodeDecision(id: string): BrainCodeDecision | null {
    const row = this.db.prepare(`SELECT * FROM brain_code_decisions WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapDecisionRow(row) : null;
  }

  listCodeDecisions(repo?: string): BrainCodeDecision[] {
    const rows = repo
      ? (this.db
          .prepare(`SELECT * FROM brain_code_decisions WHERE repo = ? ORDER BY decided_at DESC`)
          .all(repo) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(`SELECT * FROM brain_code_decisions ORDER BY decided_at DESC`)
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapDecisionRow(r));
  }

  // ==========================================================================
  // Memory Audit Ops & One-Click Undo
  // ==========================================================================

  recordMemoryOp(op: Omit<BrainMemoryOp, 'id' | 'undone' | 'createdAt'> & { id?: string; createdAt?: number }): BrainMemoryOp {
    const id = op.id ?? `mop_${randomUUID().slice(0, 12)}`;
    const createdAt = op.createdAt ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO brain_memory_ops (
          id, op_type, target_kind, target_id, before_json, after_json, reason, undone, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        id,
        op.opType,
        op.targetKind,
        op.targetId,
        op.beforeSnapshot ? JSON.stringify(op.beforeSnapshot) : null,
        op.afterSnapshot ? JSON.stringify(op.afterSnapshot) : null,
        op.reason,
        createdAt,
      );
    return {
      id,
      opType: op.opType,
      targetKind: op.targetKind,
      targetId: op.targetId,
      beforeSnapshot: op.beforeSnapshot,
      afterSnapshot: op.afterSnapshot,
      reason: op.reason,
      undone: false,
      createdAt,
    };
  }

  getMemoryOp(id: string): BrainMemoryOp | null {
    const row = this.db.prepare(`SELECT * FROM brain_memory_ops WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      opType: row.op_type as BrainMemoryOp['opType'],
      targetKind: row.target_kind as BrainMemoryOp['targetKind'],
      targetId: String(row.target_id),
      beforeSnapshot: row.before_json ? (JSON.parse(String(row.before_json)) as Record<string, unknown>) : null,
      afterSnapshot: row.after_json ? (JSON.parse(String(row.after_json)) as Record<string, unknown>) : null,
      reason: String(row.reason),
      undone: Number(row.undone) === 1,
      createdAt: Number(row.created_at),
    };
  }

  markMemoryOpUndone(id: string): void {
    this.db.prepare(`UPDATE brain_memory_ops SET undone = 1 WHERE id = ?`).run(id);
  }

  // ==========================================================================
  // Row Mappers
  // ==========================================================================

  private mapEvidenceRow(r: Record<string, unknown>): BrainEvidenceRecord {
    return {
      id: String(r.id),
      sourceKind: r.source_kind as BrainSourceKind,
      externalId: String(r.external_id),
      revision: String(r.revision ?? 'v1'),
      channelKey: r.channel_key ? String(r.channel_key) : undefined,
      rootId: r.root_id ? String(r.root_id) : undefined,
      authorId: r.author_id ? String(r.author_id) : undefined,
      authorName: r.author_name ? String(r.author_name) : undefined,
      authorKind: r.author_kind as BrainAuthorKind,
      trustTier: r.trust_tier as BrainTrustTier,
      content: String(r.content),
      metadata: r.metadata_json ? (JSON.parse(String(r.metadata_json)) as Record<string, unknown>) : undefined,
      occurredAt: Number(r.occurred_at),
      ingestedAt: Number(r.ingested_at),
      recalledCount: Number(r.recalled_count ?? 0),
    };
  }

  private mapEpisodeRow(r: Record<string, unknown>): BrainEpisode {
    return {
      id: String(r.id),
      channelKey: String(r.channel_key),
      rootId: r.root_id ? String(r.root_id) : undefined,
      title: r.title ? String(r.title) : undefined,
      evidenceIds: JSON.parse(String(r.evidence_ids_json ?? '[]')) as string[],
      summaryText: String(r.summary_text),
      startedAt: Number(r.started_at),
      endedAt: Number(r.ended_at),
      dirty: Number(r.dirty) === 1,
    };
  }

  private mapEntityRow(r: Record<string, unknown>): BrainEntity {
    return {
      id: String(r.id),
      kind: r.kind as BrainEntityKind,
      slug: String(r.slug),
      displayName: String(r.display_name),
      aliases: JSON.parse(String(r.aliases_json ?? '[]')) as string[],
      compiledTruth: String(r.compiled_truth ?? ''),
      dirty: Number(r.dirty) === 1,
      pageRevision: Number(r.page_revision ?? 0),
      pageHash: r.page_hash ? String(r.page_hash) : undefined,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapClaimRow(r: Record<string, unknown>): BrainClaim {
    return {
      id: String(r.id),
      subjectId: String(r.subject_id),
      predicate: String(r.predicate),
      qualifier: String(r.qualifier ?? ''),
      value: String(r.value),
      holderId: r.holder_id ? String(r.holder_id) : undefined,
      status: r.status as BrainClaimStatus,
      trustTier: r.trust_tier as BrainTrustTier,
      confidence: Number(r.confidence ?? 0.9),
      validFrom: Number(r.valid_from),
      validTo: r.valid_to !== null && r.valid_to !== undefined ? Number(r.valid_to) : null,
      supersededBy: r.superseded_by ? String(r.superseded_by) : null,
      verifyState: (r.verify_state as AnchorVerifyState) ?? 'ok',
      useCount: Number(r.use_count ?? 0),
      lastUsedAt: r.last_used_at !== null && r.last_used_at !== undefined ? Number(r.last_used_at) : null,
      lastVerifiedAt: r.last_verified_at !== null && r.last_verified_at !== undefined ? Number(r.last_verified_at) : null,
      citations: JSON.parse(String(r.citations_json ?? '[]')) as BrainCitation[],
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapLoopRow(r: Record<string, unknown>): BrainOpenLoop {
    return {
      id: String(r.id),
      kind: r.kind as OpenLoopKind,
      status: r.status as OpenLoopStatus,
      channelKey: String(r.channel_key),
      rootId: r.root_id ? String(r.root_id) : undefined,
      counterpartyId: r.counterparty_id ? String(r.counterparty_id) : undefined,
      counterpartyName: r.counterparty_name ? String(r.counterparty_name) : undefined,
      isVipOrBoss: Number(r.is_vip_or_boss) === 1,
      summary: String(r.summary),
      quote: r.quote ? String(r.quote) : undefined,
      sourceEvidenceId: r.source_evidence_id ? String(r.source_evidence_id) : undefined,
      linkedClaimId: r.linked_claim_id ? String(r.linked_claim_id) : undefined,
      fulfillmentEvidenceId: r.fulfillment_evidence_id ? String(r.fulfillment_evidence_id) : undefined,
      fulfillmentNote: r.fulfillment_note ? String(r.fulfillment_note) : undefined,
      digestOnly: Number(r.digest_only) === 1,
      openedAt: Number(r.opened_at),
      dueAt: r.due_at !== null && r.due_at !== undefined ? Number(r.due_at) : null,
      closedAt: r.closed_at !== null && r.closed_at !== undefined ? Number(r.closed_at) : null,
      updatedAt: Number(r.updated_at),
    };
  }

  private mapDecisionRow(r: Record<string, unknown>): BrainCodeDecision {
    return {
      id: String(r.id),
      title: String(r.title),
      summary: String(r.summary),
      status: r.status as CodeDecisionStatus,
      repo: String(r.repo),
      scopePaths: JSON.parse(String(r.scope_paths_json ?? '[]')) as string[],
      symbolIds: JSON.parse(String(r.symbol_ids_json ?? '[]')) as string[],
      implementingMrId: r.implementing_mr_id ? String(r.implementing_mr_id) : undefined,
      implementedCommitSha: r.implemented_commit_sha ? String(r.implemented_commit_sha) : undefined,
      citations: JSON.parse(String(r.citations_json ?? '[]')) as BrainCitation[],
      decidedBy: r.decided_by ? String(r.decided_by) : undefined,
      decidedAt: Number(r.decided_at),
      updatedAt: Number(r.updated_at),
    };
  }
}
