import type { Migration } from './runner.ts'

export const readingWorkMigration: Migration = {
  id: '080-reading-work',
  dependsOn: ['079-program-assistants'],
  sql: `
    CREATE TABLE IF NOT EXISTS reading_items (
      owner TEXT NOT NULL, scope TEXT NOT NULL, version TEXT NOT NULL, event TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      source TEXT NOT NULL, member TEXT NOT NULL, stream TEXT NOT NULL, session TEXT NOT NULL,
      revision TEXT NOT NULL, rubric TEXT NOT NULL, occurred TEXT NOT NULL, received INTEGER NOT NULL,
      lane TEXT NOT NULL CHECK(lane IN ('live','history')), direct INTEGER NOT NULL DEFAULT 0,
      judgment TEXT, judge TEXT, judged_at INTEGER, judge_call TEXT, candidates TEXT,
      judge_wait TEXT, deep_wait TEXT, digest_wait TEXT, graph_wait TEXT, rules TEXT, next_digest INTEGER,
      projected_at INTEGER, deep_at INTEGER, digest_at INTEGER, linked_at INTEGER, notified_at INTEGER,
      deep_call TEXT, digest_call TEXT, draft TEXT, pending_call TEXT,
      PRIMARY KEY (scope,version,event)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS reading_evidence ON reading_items(owner,member,stream,event);
    CREATE INDEX IF NOT EXISTS reading_queue ON reading_items(scope,version,lane,judged_at,judge_wait,direct,occurred);
    CREATE INDEX IF NOT EXISTS reading_windows ON reading_items(owner,session,next_digest);
    CREATE INDEX IF NOT EXISTS reading_day ON reading_items(owner,source,judged_at);
    CREATE TABLE IF NOT EXISTS reading_findings (
      owner TEXT NOT NULL, scope TEXT NOT NULL, version TEXT NOT NULL, event TEXT NOT NULL, recorded INTEGER NOT NULL,
      kind TEXT NOT NULL, summary TEXT NOT NULL, quote TEXT NOT NULL, target TEXT NOT NULL DEFAULT '', call TEXT,
      PRIMARY KEY(scope,version,event,kind,target),
      FOREIGN KEY(scope,version,event) REFERENCES reading_items(scope,version,event) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS reading_findings_date ON reading_findings(owner,recorded);
  `,
}
