import type { Migration } from './runner.ts'

export const inboundProjectionMigration: Migration = {
  id: '047-inbound-projections',
  dependsOn: ['046-dream-layer-and-ops'],
  sql: `
    CREATE TABLE IF NOT EXISTS pending_inbound_projections (
      source TEXT NOT NULL, member TEXT NOT NULL, grant_version TEXT NOT NULL,
      stream TEXT NOT NULL, event TEXT NOT NULL, received_at INTEGER NOT NULL,
      PRIMARY KEY(source, member, event)
    );
    CREATE TABLE IF NOT EXISTS wakeup_batches (target TEXT PRIMARY KEY, ids TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS pending_inbound_stream
      ON pending_inbound_projections(stream, received_at);
  `,
}
