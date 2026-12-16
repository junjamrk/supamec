import type { Migration } from './runner.ts'

/** Keeps the trigram index in step when events are erased (retention, source disconnect). */
export const eventErasureMigration: Migration = {
  id: '059-event-erasure',
  dependsOn: ['054-decision-batches'],
  sql: `
    CREATE TRIGGER IF NOT EXISTS unindex_event AFTER DELETE ON events BEGIN
      INSERT INTO events_fts(events_fts, rowid, plain_text, occurred_at, recorded_at)
        VALUES ('delete', old.rowid, old.plain_text, old.occurred_at, old.recorded_at);
    END;
  `,
}
