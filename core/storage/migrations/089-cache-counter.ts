import type { Migration } from './runner.ts'

export const cacheCounterMigration: Migration = {
  id: '089-cache-counter',
  dependsOn: ['088-session-context'],
  sql: '',
  run(db) {
    if (db.prepare("SELECT 1 FROM pragma_table_info('model_usage') WHERE name='cacheReported'").get()) return
    db.exec('ALTER TABLE model_usage ADD COLUMN cacheReported INTEGER CHECK (cacheReported IN (0, 1))')
    db.exec("UPDATE model_usage SET cacheReported=1 WHERE measurement='measured' AND cached>0 AND cached<=input")
  },
}
