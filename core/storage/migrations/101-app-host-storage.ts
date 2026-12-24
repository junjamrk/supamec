import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'

const APP_HOST_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS app_kv_storage (
  owner TEXT NOT NULL,
  app_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL CHECK(json_valid(value_json)),
  byte_size INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(owner, app_id, key)
) STRICT;

CREATE TABLE IF NOT EXISTS app_directory_installs (
  owner TEXT NOT NULL,
  app_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  provenance TEXT NOT NULL CHECK(provenance IN ('owner_authored', 'signed_package', 'builtin_sample')),
  directory_path TEXT NOT NULL,
  version TEXT NOT NULL,
  snapshot_sha256 TEXT NOT NULL,
  approved_permissions_json TEXT NOT NULL CHECK(json_valid(approved_permissions_json)),
  manifest_json TEXT NOT NULL CHECK(json_valid(manifest_json)),
  enabled INTEGER NOT NULL DEFAULT 1,
  publisher_key_id TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  crash_count INTEGER NOT NULL DEFAULT 0,
  disabled_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(owner, app_id)
) STRICT;

CREATE TABLE IF NOT EXISTS app_notices (
  notice_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  app_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS app_publisher_pins (
  owner TEXT NOT NULL,
  app_id TEXT NOT NULL,
  publisher_key_id TEXT NOT NULL,
  PRIMARY KEY(owner, app_id)
) STRICT;

CREATE TABLE IF NOT EXISTS app_permission_grants (
  grant_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  app_id TEXT NOT NULL,
  requested_json TEXT NOT NULL CHECK(json_valid(requested_json)),
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending', 'approved', 'denied')),
  staged_snapshot_sha256 TEXT,
  staged_dir TEXT,
  decided_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS app_action_ledger (
  action_log_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  app_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  caller TEXT NOT NULL CHECK(caller IN ('app_ui', 'chief', 'app_worker')),
  outcome TEXT NOT NULL CHECK(outcome IN ('executed', 'scheduled_auto_undo', 'pending_owner_approval', 'executing', 'denied', 'unknown')),
  simulated_paper INTEGER NOT NULL DEFAULT 1,
  involves_money INTEGER NOT NULL DEFAULT 0,
  currency TEXT,
  amount REAL,
  day TEXT NOT NULL,
  outbound_intent_id TEXT,
  undo_deadline_ms INTEGER,
  installation_id TEXT,
  snapshot_sha256 TEXT,
  args_json TEXT NOT NULL CHECK(json_valid(args_json)),
  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS app_agent_usage (
  usage_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  app_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('ask', 'decide')),
  tokens INTEGER NOT NULL,
  cost_usd REAL NOT NULL DEFAULT 0,
  day TEXT NOT NULL,
  occurred_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS app_registry_sources (
  owner TEXT NOT NULL,
  registry_id TEXT NOT NULL,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  public_key_pem TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  cached_catalog_json TEXT CHECK(cached_catalog_json IS NULL OR json_valid(cached_catalog_json)),
  fetched_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(owner, registry_id)
) STRICT;
`

const APP_HOST_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_app_kv_storage_updated
  ON app_kv_storage(owner, app_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_app_directory_installs_owner_enabled
  ON app_directory_installs(owner, enabled, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_app_permission_grants_lookup
  ON app_permission_grants(owner, app_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_app_action_ledger_spend
  ON app_action_ledger(owner, app_id, day, involves_money, simulated_paper, outcome);
CREATE INDEX IF NOT EXISTS idx_app_action_ledger_history
  ON app_action_ledger(owner, app_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_app_action_ledger_undo
  ON app_action_ledger(outcome, undo_deadline_ms);
CREATE INDEX IF NOT EXISTS idx_app_agent_usage_hour
  ON app_agent_usage(owner, app_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_app_agent_usage_day
  ON app_agent_usage(owner, app_id, day);
CREATE INDEX IF NOT EXISTS idx_app_registry_sources_owner
  ON app_registry_sources(owner, enabled);
`

export const APP_HOST_STORAGE_SQL = `${APP_HOST_TABLES_SQL}\n${APP_HOST_INDEXES_SQL}`

interface TableColumnInfo {
  readonly name: string
  readonly pk: number
}

function getTableColumns(db: DatabaseSync, table: string): TableColumnInfo[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; pk: number }>)
    .map((r) => ({ name: String(r.name), pk: Number(r.pk) }))
}

function getTableSql(db: DatabaseSync, table: string): string {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql?: string } | undefined
  return String(row?.sql ?? '')
}

function upgradeLegacyAppHostTables(db: DatabaseSync): void {
  // 1. Upgrade app_permission_grants missing staged columns.
  const grantCols = new Set(getTableColumns(db, 'app_permission_grants').map((c) => c.name))
  if (!grantCols.has('staged_snapshot_sha256')) {
    db.exec('ALTER TABLE app_permission_grants ADD COLUMN staged_snapshot_sha256 TEXT')
  }
  if (!grantCols.has('staged_dir')) {
    db.exec('ALTER TABLE app_permission_grants ADD COLUMN staged_dir TEXT')
  }

  // 2. Upgrade app_action_ledger if missing executing outcome check or new columns.
  const ledgerCols = new Set(getTableColumns(db, 'app_action_ledger').map((c) => c.name))
  const ledgerSql = getTableSql(db, 'app_action_ledger')
  const needsLedgerRebuild =
    !ledgerSql.includes("'executing'")
    || !ledgerSql.includes("'unknown'")
    || !ledgerCols.has('undo_deadline_ms')
    || !ledgerCols.has('installation_id')
    || !ledgerCols.has('snapshot_sha256')
  if (needsLedgerRebuild) {
    const undoSel = ledgerCols.has('undo_deadline_ms') ? 'undo_deadline_ms' : 'NULL'
    const instSel = ledgerCols.has('installation_id') ? 'installation_id' : 'NULL'
    const shaSel = ledgerCols.has('snapshot_sha256') ? 'snapshot_sha256' : 'NULL'
    db.exec('SAVEPOINT app_host_upgrade_ledger;')
    try {
      db.exec(`
        CREATE TABLE app_action_ledger__v2 (
          action_log_id TEXT PRIMARY KEY,
          owner TEXT NOT NULL,
          app_id TEXT NOT NULL,
          action_id TEXT NOT NULL,
          caller TEXT NOT NULL CHECK(caller IN ('app_ui', 'chief', 'app_worker')),
          outcome TEXT NOT NULL CHECK(outcome IN ('executed', 'scheduled_auto_undo', 'pending_owner_approval', 'executing', 'denied', 'unknown')),
          simulated_paper INTEGER NOT NULL DEFAULT 1,
          involves_money INTEGER NOT NULL DEFAULT 0,
          currency TEXT,
          amount REAL,
          day TEXT NOT NULL,
          outbound_intent_id TEXT,
          undo_deadline_ms INTEGER,
          installation_id TEXT,
          snapshot_sha256 TEXT,
          args_json TEXT NOT NULL CHECK(json_valid(args_json)),
          result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
          created_at INTEGER NOT NULL
        ) STRICT;
        INSERT INTO app_action_ledger__v2 (
          action_log_id, owner, app_id, action_id, caller, outcome,
          simulated_paper, involves_money, currency, amount, day,
          outbound_intent_id, undo_deadline_ms, installation_id, snapshot_sha256,
          args_json, result_json, created_at
        )
        SELECT
          action_log_id, owner, app_id, action_id, caller, outcome,
          simulated_paper, involves_money, currency, amount, day,
          outbound_intent_id, ${undoSel}, ${instSel}, ${shaSel},
          args_json, result_json, created_at
        FROM app_action_ledger;
        DROP TABLE app_action_ledger;
        ALTER TABLE app_action_ledger__v2 RENAME TO app_action_ledger;
      `)
      db.exec('RELEASE SAVEPOINT app_host_upgrade_ledger;')
    } catch (err) {
      db.exec('ROLLBACK TO SAVEPOINT app_host_upgrade_ledger; RELEASE SAVEPOINT app_host_upgrade_ledger;')
      throw err
    }
  }

  // 3. Upgrade app_registry_sources from single-column registry_id PK to composite (owner, registry_id) PK.
  const regPkCols = getTableColumns(db, 'app_registry_sources').filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name)
  if (regPkCols.length !== 2 || regPkCols[0] !== 'owner' || regPkCols[1] !== 'registry_id') {
    db.exec('SAVEPOINT app_host_upgrade_registry;')
    try {
      db.exec(`
        CREATE TABLE app_registry_sources__v2 (
          owner TEXT NOT NULL,
          registry_id TEXT NOT NULL,
          name TEXT NOT NULL,
          url TEXT NOT NULL,
          public_key_pem TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1,
          cached_catalog_json TEXT CHECK(cached_catalog_json IS NULL OR json_valid(cached_catalog_json)),
          fetched_at INTEGER,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY(owner, registry_id)
        ) STRICT;
        INSERT OR REPLACE INTO app_registry_sources__v2 (
          owner, registry_id, name, url, public_key_pem, enabled, cached_catalog_json, fetched_at, updated_at
        )
        SELECT owner, registry_id, name, url, public_key_pem, enabled, cached_catalog_json, fetched_at, updated_at
        FROM app_registry_sources;
        DROP TABLE app_registry_sources;
        ALTER TABLE app_registry_sources__v2 RENAME TO app_registry_sources;
      `)
      db.exec('RELEASE SAVEPOINT app_host_upgrade_registry;')
    } catch (err) {
      db.exec('ROLLBACK TO SAVEPOINT app_host_upgrade_registry; RELEASE SAVEPOINT app_host_upgrade_registry;')
      throw err
    }
  }
}

/** Idempotent schema bootstrapper + transactional legacy-table upgrader preserving all existing rows. */
export function ensureAppHostStorageSchema(db: DatabaseSync): void {
  db.exec(APP_HOST_TABLES_SQL)
  upgradeLegacyAppHostTables(db)
  db.exec(APP_HOST_INDEXES_SQL)
}

export const appHostStorageMigration: Migration = {
  id: '101-app-host-storage',
  dependsOn: ['097-reading-digest-tries'],
  // Keep `sql` empty so `run(db)` executes tables -> legacy column/PK upgrades -> indexes in strict order!
  sql: '',
  run(db) {
    ensureAppHostStorageSchema(db)
  },
}
