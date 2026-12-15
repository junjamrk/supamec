import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'

export const CODE_INTEL_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS code_files (
    workspace_root TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    language TEXT NOT NULL,
    mtime_ms REAL NOT NULL,
    size_bytes INTEGER NOT NULL,
    content_sha256 TEXT NOT NULL,
    line_count INTEGER NOT NULL DEFAULT 0,
    content TEXT NOT NULL,
    indexed_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_root, rel_path)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_code_files_ws_lang ON code_files(workspace_root, language);

  CREATE VIRTUAL TABLE IF NOT EXISTS code_files_fts USING fts5(
    workspace_root UNINDEXED,
    rel_path,
    content,
    tokenize='trigram'
  );

  CREATE TABLE IF NOT EXISTS code_symbols (
    symbol_id TEXT PRIMARY KEY,
    workspace_root TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    name TEXT NOT NULL,
    qualified_name TEXT NOT NULL,
    kind TEXT NOT NULL,
    language TEXT NOT NULL,
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    start_col INTEGER NOT NULL DEFAULT 0,
    end_col INTEGER NOT NULL DEFAULT 0,
    signature TEXT NOT NULL DEFAULT '',
    exported INTEGER NOT NULL DEFAULT 0 CHECK (exported IN (0, 1)),
    source TEXT NOT NULL DEFAULT 'ast' CHECK (source IN ('wasm_ast', 'fallback_ast', 'ast', 'scip'))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_code_symbols_ws_name ON code_symbols(workspace_root, name);
  CREATE INDEX IF NOT EXISTS idx_code_symbols_ws_file ON code_symbols(workspace_root, rel_path);
  CREATE INDEX IF NOT EXISTS idx_code_symbols_ws_qual ON code_symbols(workspace_root, qualified_name);

  CREATE TABLE IF NOT EXISTS code_edges (
    edge_id TEXT PRIMARY KEY,
    workspace_root TEXT NOT NULL,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('file', 'symbol')),
    source_id TEXT NOT NULL,
    source_file TEXT NOT NULL,
    target_kind TEXT NOT NULL CHECK (target_kind IN ('file', 'symbol')),
    target_id TEXT NOT NULL,
    target_file TEXT,
    relation TEXT NOT NULL CHECK (relation IN ('IMPORTS', 'CALLS', 'REFERENCES', 'DEFINES', 'IMPLEMENTS', 'FILE_CHANGES_WITH')),
    weight REAL NOT NULL DEFAULT 1.0,
    line INTEGER,
    col INTEGER,
    origin TEXT NOT NULL DEFAULT 'ast' CHECK (origin IN ('wasm_ast', 'fallback_ast', 'ast', 'git_cochange', 'scip', 'sourcegraph')),
    metadata_json TEXT NOT NULL DEFAULT '{}'
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_code_edges_ws_src ON code_edges(workspace_root, source_id, relation);
  CREATE INDEX IF NOT EXISTS idx_code_edges_ws_tgt ON code_edges(workspace_root, target_id, relation);
  CREATE INDEX IF NOT EXISTS idx_code_edges_ws_file ON code_edges(workspace_root, source_file, relation);
  CREATE INDEX IF NOT EXISTS idx_code_edges_ws_tfile ON code_edges(workspace_root, target_file, relation);

  CREATE TABLE IF NOT EXISTS code_index_meta (
    workspace_root TEXT NOT NULL,
    meta_key TEXT NOT NULL,
    meta_value TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_root, meta_key)
  ) STRICT;
`

export const VECTORLESS_KB_SCHEMA_SQL = `
  DROP TABLE IF EXISTS kb_vectors;

  CREATE TABLE IF NOT EXISTS kb_brain_notes (
    owner TEXT NOT NULL,
    brain TEXT NOT NULL CHECK (brain IN ('private', 'work')),
    note_key TEXT NOT NULL,
    note_value TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner, brain, note_key)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_kb_brain_notes_lookup ON kb_brain_notes(owner, note_key, updated_at DESC);

  CREATE TABLE IF NOT EXISTS kb_claim_sources (
    id TEXT PRIMARY KEY,
    claim_id TEXT NOT NULL,
    source_ref TEXT NOT NULL,
    quote TEXT,
    trust_tag TEXT NOT NULL,
    observed_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_kb_claim_sources_claim ON kb_claim_sources(claim_id, observed_at DESC);

  CREATE TABLE IF NOT EXISTS kb_query_rewrites (
    cache_key TEXT PRIMARY KEY,
    query TEXT NOT NULL,
    max_sensitivity TEXT NOT NULL CHECK (max_sensitivity IN ('normal', 'l4', 'unknown')),
    terms_json TEXT NOT NULL CHECK (json_valid(terms_json)),
    model TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_kb_query_rewrites_exp ON kb_query_rewrites(expires_at);

  CREATE TABLE IF NOT EXISTS kb_doc2query (
    doc_id TEXT PRIMARY KEY,
    brain TEXT NOT NULL CHECK (brain IN ('private', 'work')),
    slug TEXT NOT NULL,
    queries_json TEXT NOT NULL CHECK (json_valid(queries_json)),
    bilingual_terms_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(bilingual_terms_json)),
    content_sha256 TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_kb_doc2query_slug ON kb_doc2query(brain, slug);
`

export function ensureCodeIntelSchema(db: DatabaseSync): void {
  db.exec(CODE_INTEL_SCHEMA_SQL)
}

export function ensureVectorlessAndCodeIntelSchema(db: DatabaseSync): void {
  db.exec(VECTORLESS_KB_SCHEMA_SQL)
  db.exec(CODE_INTEL_SCHEMA_SQL)
}

/**
 * Schema initializer for isolated per-brain SQLite files (`private-kb.sqlite` / `work-kb.sqlite`).
 * Drops any legacy `kb_vectors` table and enforces single-brain isolation via `kb_meta`.
 */
export function ensureIsolatedBrainKbSchema(
  db: DatabaseSync,
  brain: 'private' | 'work',
  dbPathForError = ':memory:',
): void {
  const main = db.prepare('PRAGMA database_list').all().find(r => r.name === 'main')
  if (main?.file !== '') {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;')
  }
  db.exec(`
    DROP TABLE IF EXISTS kb_vectors;

    CREATE TABLE IF NOT EXISTS kb_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS kb_docs (
      doc_id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      compiled_truth TEXT NOT NULL,
      timeline TEXT NOT NULL,
      body TEXT NOT NULL,
      trust_tag TEXT NOT NULL CHECK (trust_tag IN ('owner_verified','agent_dreamed','third_party_untrusted','repo_declared')),
      sensitivity TEXT NOT NULL CHECK (sensitivity IN ('normal','l4','unknown')),
      source_ref TEXT NOT NULL,
      wikilinks_json TEXT NOT NULL DEFAULT '[]',
      frontmatter_json TEXT NOT NULL DEFAULT '{}',
      content_hash TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS kb_docs_slug ON kb_docs(slug);
    CREATE INDEX IF NOT EXISTS kb_docs_sens ON kb_docs(sensitivity, trust_tag);

    CREATE TABLE IF NOT EXISTS kb_links (
      from_slug TEXT NOT NULL,
      to_slug TEXT NOT NULL,
      relation_type TEXT NOT NULL DEFAULT 'related',
      weight REAL NOT NULL DEFAULT 0.4,
      PRIMARY KEY (from_slug, to_slug)
    );
    CREATE INDEX IF NOT EXISTS kb_links_to ON kb_links(to_slug);

    CREATE TABLE IF NOT EXISTS kb_doc2query (
      doc_id TEXT PRIMARY KEY,
      brain TEXT NOT NULL CHECK (brain IN ('private', 'work')),
      slug TEXT NOT NULL,
      queries_json TEXT NOT NULL CHECK (json_valid(queries_json)),
      bilingual_terms_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(bilingual_terms_json)),
      content_sha256 TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_kb_doc2query_slug ON kb_doc2query(brain, slug);
  `)
  const linkCols = new Set(db.prepare('PRAGMA table_info(kb_links)').all().map(r => String(r.name)))
  if (!linkCols.has('relation_type')) {
    db.exec("ALTER TABLE kb_links ADD COLUMN relation_type TEXT NOT NULL DEFAULT 'related'")
  }
  if (!linkCols.has('weight')) {
    db.exec('ALTER TABLE kb_links ADD COLUMN weight REAL NOT NULL DEFAULT 0.4')
  }
  db.exec('PRAGMA foreign_keys=ON')

  const existingBrain = db.prepare("SELECT value FROM kb_meta WHERE key = 'brain'").get() as { value?: string } | undefined
  if (existingBrain && existingBrain.value !== brain) {
    throw new Error(
      `Brain isolation violation: DB at ${dbPathForError} belongs to '${existingBrain.value}', cannot open as '${brain}'`,
    )
  }
  db.prepare("INSERT OR IGNORE INTO kb_meta(key, value) VALUES ('brain', ?)").run(brain)
}

export const vectorlessAndCodeIntelMigration: Migration = {
  id: '041-vectorless-and-code-intel',
  dependsOn: ['040-single-track-convergence'],
  disableForeignKeys: true,
  sql: '',
  run(db) {
    ensureVectorlessAndCodeIntelSchema(db)
  },
}
