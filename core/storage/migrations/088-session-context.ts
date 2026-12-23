import type { Migration } from './runner.ts'

export const sessionContextMigration: Migration = {
  id: '088-session-context',
  dependsOn: ['087-usage-latency'],
  sql: '',
  run(db) {
    for (const [table, column] of [
      ['sessions', 'context_nonce'],
      ['durable_transcript', 'model_prefix'],
      ['durable_transcript', 'model_scope'],
    ] as const) {
      if (!db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(table, column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`)
      }
    }
  },
}
