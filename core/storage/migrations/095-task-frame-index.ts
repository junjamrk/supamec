import type { Migration } from './runner.ts'

export const taskFrameIndexMigration: Migration = {
  id: '095-task-frame-index', dependsOn: ['094-task-schedule'],
  sql: 'CREATE INDEX IF NOT EXISTS artifacts_by_frame ON artifacts_index(owner,situation_id,artifact_key)',
}
