import type { Migration } from './runner.ts'

// 两端始终是任务编号。线索合并、拆分、改名都不能改变一条线的身份。
export const taskCanvasMigration: Migration = {
  id: '093-task-canvas', dependsOn: ['092-reading-wake'],
  sql: `
    CREATE TABLE IF NOT EXISTS task_lines(
      owner TEXT NOT NULL, predecessor TEXT NOT NULL, successor TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('wait','order','conflict')),
      origin TEXT NOT NULL CHECK(origin IN ('agent','owner','reply','removed')),
      event TEXT REFERENCES events(id) ON DELETE CASCADE, changed_at INTEGER NOT NULL,
      PRIMARY KEY(owner,predecessor,successor,kind),
      CHECK(predecessor<>successor), CHECK(kind<>'conflict' OR predecessor<successor),
      CHECK((origin IN ('agent','reply'))=(event IS NOT NULL))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS task_prerequisites ON task_lines(owner,successor,kind);
    CREATE TABLE IF NOT EXISTS task_detachments(
      owner TEXT NOT NULL, item TEXT NOT NULL, detached_at INTEGER NOT NULL,
      PRIMARY KEY(owner,item)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS canvas_actions(
      owner TEXT NOT NULL, request_id TEXT NOT NULL, fingerprint TEXT NOT NULL, recorded_at INTEGER NOT NULL,
      PRIMARY KEY(owner,request_id)
    ) STRICT;
  `,
}
