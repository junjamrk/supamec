import type { DatabaseSync } from 'node:sqlite'

const FTS_SCHEMA_VERSION = 'v4_7col_porter'

export function ensureCjkFtsSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS kb_fts_state (
      doc_id TEXT PRIMARY KEY,
      content_sha256 TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `)
  const existingCols = db.prepare('PRAGMA table_info(kb_fts)').all().map(r => String(r.name))
  const expectedCols = ['doc_id', 'slug', 'title', 'aliases_queries', 'compiled_truth', 'facts_table', 'body_timeline']
  const needsUpgrade = existingCols.length > 0 && (
    existingCols.length !== expectedCols.length
    || expectedCols.some((c, i) => existingCols[i] !== c)
  )
  if (needsUpgrade) {
    db.exec('DROP TABLE IF EXISTS kb_fts; DELETE FROM kb_fts_state;')
  }

  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS kb_fts USING fts5(
      doc_id UNINDEXED,
      slug,
      title,
      aliases_queries,
      compiled_truth,
      facts_table,
      body_timeline,
      tokenize='porter unicode61'
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS kb_fts_trigram USING fts5(
      doc_id UNINDEXED,
      text,
      tokenize='trigram'
    );
  `)
  // Record schema marker if kb_meta exists
  try {
    const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kb_meta'").get()
    if (hasMeta) {
      const cur = db.prepare("SELECT value FROM kb_meta WHERE key = 'fts_schema_version'").get() as { value?: string } | undefined
      if (cur?.value !== FTS_SCHEMA_VERSION) {
        db.prepare("INSERT OR REPLACE INTO kb_meta(key, value) VALUES ('fts_schema_version', ?)").run(FTS_SCHEMA_VERSION)
      }
    }
  } catch {
    // kb_meta optional in standalone CjkFtsIndex tests
  }
}
