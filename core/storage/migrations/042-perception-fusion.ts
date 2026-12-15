import type { DatabaseSync } from 'node:sqlite'
import {
  PERCEPTION_DDL_SQL, PERCEPTION_CORE_BASE_DDL_SQL,
  PERCEPTION_CORE_DDL_SQL,
} from './perception-schema.ts'
import type { Migration } from './runner.ts'

export const PERCEPTION_FUSION_INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS idx_open_loops_situation ON open_loops(owner, entity_key, unified_state);
`

export function ensurePerceptionFusionSchema(db: DatabaseSync): void {
  const ledger = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='schema_migrations'").get()
  const applied = (id: string) => Boolean(ledger && db.prepare('SELECT 1 FROM schema_migrations WHERE id=?').get(id))
  if (applied('050-perception-convergence')) db.exec(PERCEPTION_DDL_SQL)
  else if (applied('045-v6-single-source-convergence')) db.exec(PERCEPTION_CORE_BASE_DDL_SQL)
  else db.exec(PERCEPTION_CORE_DDL_SQL)
  db.exec(PERCEPTION_FUSION_INDEXES_SQL)
}

export const perceptionFusionMigration: Migration = {
  id: '042-perception-fusion',
  dependsOn: ['041-vectorless-and-code-intel'],
  sql: '',
  run(db) {
    ensurePerceptionFusionSchema(db)
  },
}
