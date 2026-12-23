import type { Migration } from './runner.ts'

export const usageLatencyMigration: Migration = {
  id: '087-usage-latency',
  dependsOn: ['086-reading-parts'],
  sql: '',
  run(db) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('model_usage') WHERE name='elapsedMs'").get()) {
      db.exec('ALTER TABLE model_usage ADD COLUMN elapsedMs INTEGER CHECK (elapsedMs >= 0)')
    }
  },
}
