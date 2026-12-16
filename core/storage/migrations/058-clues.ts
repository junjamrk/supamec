import type { Migration } from './runner.ts'

/**
 * Clue index: hard anchors per situation/artifact node, data-driven hub blocklist, and the alias
 * table that records union-find merges (an alias always points at a live canonical situation).
 */
export const cluesMigration: Migration = {
  id: '058-clues',
  dependsOn: ['054-decision-batches'],
  sql: `
    CREATE TABLE IF NOT EXISTS clue_anchors (
      owner TEXT NOT NULL, anchor TEXT NOT NULL, node TEXT NOT NULL, stream_id TEXT NOT NULL,
      first_seen_at INTEGER NOT NULL,
      PRIMARY KEY(owner, anchor, node, stream_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS clue_anchors_by_node ON clue_anchors(owner, node);
    CREATE TABLE IF NOT EXISTS clue_anchor_hubs (
      owner TEXT NOT NULL, anchor TEXT NOT NULL, streams INTEGER NOT NULL, detected_at INTEGER NOT NULL,
      PRIMARY KEY(owner, anchor)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS situation_aliases (
      owner TEXT NOT NULL, alias_id TEXT NOT NULL, situation_id TEXT NOT NULL,
      reason TEXT NOT NULL, merged_at INTEGER NOT NULL,
      PRIMARY KEY(owner, alias_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS situation_aliases_by_target ON situation_aliases(owner, situation_id);
  `,
}
