import type { Migration } from './runner.ts'

export const observationRuntimeMigration: Migration = {
  id:'053-observation-runtime',
  dependsOn:['052-owner-identities'],
  sql:`
    CREATE TABLE IF NOT EXISTS app_observations (
      event_id TEXT PRIMARY KEY, owner TEXT NOT NULL, source TEXT NOT NULL, installation TEXT NOT NULL,
      grant_version TEXT NOT NULL, subject TEXT NOT NULL, observed_at INTEGER NOT NULL, received_at INTEGER NOT NULL,
      payload TEXT NOT NULL CHECK(json_valid(payload)),
      status TEXT NOT NULL CHECK(status IN ('baseline','pending','running','completed','verified','rejected','failed','revoked')),
      progress TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(progress))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS app_observation_work ON app_observations(owner,source,installation,grant_version,status,observed_at);
    CREATE INDEX IF NOT EXISTS app_observation_history ON app_observations(owner,source,installation,grant_version,subject,observed_at);
    CREATE UNIQUE INDEX IF NOT EXISTS app_outcome_evidence ON app_observations(
      owner,source,installation,grant_version,json_extract(progress,'$.feedback.reference'),
      json_extract(progress,'$.feedback.version')) WHERE status IN ('verified','rejected');
    CREATE TABLE IF NOT EXISTS app_source_checkpoint (
      owner TEXT NOT NULL, source TEXT NOT NULL, installation TEXT NOT NULL,
      grant_version TEXT NOT NULL, scanned_at INTEGER NOT NULL,
      PRIMARY KEY(owner,source,installation)
    ) STRICT;
  `,
}
