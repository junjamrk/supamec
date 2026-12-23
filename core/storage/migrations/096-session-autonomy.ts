import type { Migration } from './runner.ts'

// 升级时无法区分原记录最后一次更新是改权限还是改显示。保守地从这次更新算起。
export const sessionAutonomyMigration: Migration = {
  id: '096-session-autonomy',
  dependsOn: ['095-task-frame-index'],
  sql: '',
  run(db) {
    if (db.prepare("SELECT 1 FROM pragma_table_info('session_state') WHERE name='autonomy_at'").get()) return
    db.exec('ALTER TABLE session_state ADD COLUMN autonomy_at INTEGER')
  },
}
