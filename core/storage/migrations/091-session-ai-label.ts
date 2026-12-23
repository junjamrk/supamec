import type { Migration } from './runner.ts'

export const aiLabelMigration: Migration = {
  id: '091-session-ai-label',
  dependsOn: ['090-session-missed-replies'],
  sql: '',
  run(db) {
    if (db.prepare("SELECT 1 FROM pragma_table_info('session_state') WHERE name='ai_label'").get()) return
    db.exec('ALTER TABLE session_state ADD COLUMN ai_label INTEGER NOT NULL DEFAULT 1 CHECK(ai_label IN (0,1))')
  },
}
