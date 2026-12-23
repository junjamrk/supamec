import type { Migration } from './runner.ts'

// 已有记录按失败零次开始：之前的窗口要么已经摘读，要么由下一次简报重新取。
export const readingDigestTriesMigration: Migration = {
  id: '097-reading-digest-tries',
  dependsOn: ['096-session-autonomy'],
  sql: '',
  run(db) {
    if (db.prepare("SELECT 1 FROM pragma_table_info('reading_items') WHERE name='digest_tries'").get()) return
    db.exec('ALTER TABLE reading_items ADD COLUMN digest_tries INTEGER')
  },
}
