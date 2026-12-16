import type { Migration } from './runner.ts'

/**
 * Remote access: devices paired to reach Core over the tailnet. Only a SHA-256 of each device token
 * is stored; the token itself is shown once at pairing. The owner's on/off choice for remote access
 * is kept here so it survives restarts (the config value is only the default).
 */
export const remoteDevicesMigration: Migration = {
  id: '065-remote-devices',
  dependsOn: ['064-responsibility-loops'],
  sql: `
    CREATE TABLE IF NOT EXISTS remote_devices (
      device_id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER,
      last_seen_login TEXT,
      revoked_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_remote_devices_owner ON remote_devices(owner, revoked_at, created_at DESC);

    CREATE TABLE IF NOT EXISTS remote_access_state (
      owner TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      updated_at INTEGER NOT NULL
    ) STRICT;
  `,
}
