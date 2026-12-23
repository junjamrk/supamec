import type { Migration } from './runner.ts'

// 建立时间箭头时保留前件的原始时间。读画布不改基准。
export const taskScheduleMigration: Migration = {
  id: '094-task-schedule', dependsOn: ['093-task-canvas'], sql: '',
  run(db) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('task_lines') WHERE name='scheduled_at'").get()) {
      db.exec('ALTER TABLE task_lines ADD COLUMN scheduled_at TEXT')
    }
    db.exec(`CREATE INDEX IF NOT EXISTS task_holds ON reading_items(owner,scope,version,event)
      WHERE deep_wait='prerequisite' AND rules IS NULL`)
  },
}
