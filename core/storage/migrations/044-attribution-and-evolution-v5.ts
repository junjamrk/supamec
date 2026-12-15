import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'

export function ensureAttributionV5Schema(db: DatabaseSync): void {
  const hasTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'memory_attributions'").get(),
  )
  if (!hasTable) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_attributions (
        attribution_id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        brain TEXT NOT NULL CHECK (brain IN ('work', 'private')),
        source_kind TEXT NOT NULL CHECK (source_kind IN ('claim', 'page', 'style_rule', 'evolution_rule')),
        source_id TEXT NOT NULL,
        conversation_id TEXT,
        outcome TEXT NOT NULL CHECK (outcome IN ('used_approved', 'used_implicit', 'edited', 'rejected', 'unused')),
        weight REAL NOT NULL DEFAULT 1.0,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_memory_attr_source
        ON memory_attributions(owner, source_kind, source_id, created_at DESC);
    `)
    return
  }

  const cols = db.prepare('PRAGMA table_info(memory_attributions)').all() as Array<{ name?: string }>
  const hasWeightCol = cols.some(c => c.name === 'weight')
  const ddlRow = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'memory_attributions'")
    .get() as { sql?: string } | undefined
  const ddlSql = ddlRow?.sql ?? ''
  const supportsEvolutionRule = ddlSql.includes('evolution_rule')
  const supportsUsedImplicit = ddlSql.includes('used_implicit')

  if (hasWeightCol && supportsEvolutionRule && supportsUsedImplicit) {
    return
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_attributions_v5_mig (
      attribution_id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      brain TEXT NOT NULL CHECK (brain IN ('work', 'private')),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('claim', 'page', 'style_rule', 'evolution_rule')),
      source_id TEXT NOT NULL,
      conversation_id TEXT,
      outcome TEXT NOT NULL CHECK (outcome IN ('used_approved', 'used_implicit', 'edited', 'rejected', 'unused')),
      weight REAL NOT NULL DEFAULT 1.0,
      created_at INTEGER NOT NULL
    ) STRICT;
  `)

  if (hasWeightCol) {
    db.exec(`
      INSERT OR IGNORE INTO memory_attributions_v5_mig (
        attribution_id, owner, brain, source_kind, source_id, conversation_id, outcome, weight, created_at
      )
      SELECT
        attribution_id, owner, brain, source_kind, source_id, conversation_id, outcome, COALESCE(weight, 1.0), created_at
      FROM memory_attributions;
    `)
  } else {
    db.exec(`
      INSERT OR IGNORE INTO memory_attributions_v5_mig (
        attribution_id, owner, brain, source_kind, source_id, conversation_id, outcome, weight, created_at
      )
      SELECT
        attribution_id, owner, brain, source_kind, source_id, conversation_id, outcome, 1.0, created_at
      FROM memory_attributions;
    `)
  }

  db.exec(`
    DROP TABLE memory_attributions;
    ALTER TABLE memory_attributions_v5_mig RENAME TO memory_attributions;
    CREATE INDEX IF NOT EXISTS idx_memory_attr_source
      ON memory_attributions(owner, source_kind, source_id, created_at DESC);
  `)
}

export const attributionAndEvolutionV5Migration: Migration = {
  id: '044-attribution-and-evolution-v5',
  dependsOn: ['043-self-evolution-probation'],
  sql: '',
  run(db) {
    ensureAttributionV5Schema(db)
  },
}
