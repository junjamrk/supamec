import type { Migration } from './runner.ts'

export const readingPartsMigration: Migration = {
  id: '086-reading-parts',
  dependsOn: ['085-reading-routine-waits'],
  sql: '',
  run(db) {
    for (const field of ['judge_checkpoint', 'adoption']) {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('reading_items') WHERE name=?").get(field)) {
        db.exec(`ALTER TABLE reading_items ADD COLUMN ${field} TEXT CHECK(json_valid(${field}) OR ${field} IS NULL)`)
      }
    }
  },
}
