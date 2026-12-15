import { migrationLedgerSql } from './001-core.ts'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export type Migration = {
  id: string
  dependsOn?: readonly string[]
  sql: string
  disableForeignKeys?: boolean
  run?: (db: DatabaseSync) => void
}
const baseId = '001-core'

function atomic<T>(db: DatabaseSync, body: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try { const value = body(); db.exec('COMMIT'); return value }
  catch (error) { db.exec('ROLLBACK'); throw error }
}

function configureConnectionPragmas(db: DatabaseSync): void {
  const currentTimeout = Number(db.prepare('PRAGMA busy_timeout').get()?.timeout)
  if (currentTimeout < 5000) db.exec('PRAGMA busy_timeout=5000')
  db.exec('PRAGMA foreign_keys=ON')
  if (db.prepare('PRAGMA foreign_keys').get()?.foreign_keys !== 1) throw Error('Failed to enable SQLite foreign_keys enforcement')

  const main = db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')
  const mode = db.prepare('PRAGMA main.journal_mode=WAL').get()?.journal_mode
  if (mode !== 'wal' && !(main?.file === '' && mode === 'memory')) {
    throw Error('Failed to enable WAL journal mode for this SQLite database')
  }
  db.exec('PRAGMA synchronous=NORMAL')
  if (db.prepare('PRAGMA synchronous').get()?.synchronous !== 1) throw Error('Failed to set SQLite synchronous mode to NORMAL')
}

function verifyDatabaseQuickCheck(db: DatabaseSync) {
  const rows = db.prepare('PRAGMA main.quick_check(1)').all()
  if (rows.length !== 1 || rows[0]?.quick_check !== 'ok') throw Error('Legacy database failed SQLite quick_check')
}

function verifyExistingLedger(db: DatabaseSync) {
  const columns = db.prepare('PRAGMA main.table_info(schema_migrations)').all()
  const [id, applied] = columns
  if (columns.length !== 2 || id?.name !== 'id' || id.type !== 'TEXT' || id.pk !== 1 ||
      applied?.name !== 'applied_at' || applied.type !== 'TEXT' || applied.notnull !== 1) {
    throw Error('Corrupt migration ledger structure')
  }
}

// T1 had no ledger. Only adopt an existing database that actually contains the frozen T1 schema.
function verifyLegacy(db: DatabaseSync, baseSql: string) {
  const reference = new DatabaseSync(':memory:')
  try {
    verifyDatabaseQuickCheck(db)
    reference.exec(baseSql)
    const lookup = db.prepare('SELECT sql FROM sqlite_schema WHERE type=? AND name=?')
    for (const row of reference.prepare("SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'").all()) {
      const existing = lookup.get(row.type!, row.name!)
      if (!existing || existing.sql !== row.sql) throw Error('Incompatible v1 schema: ' + row.name)
    }
  } finally { reference.close() }
}

// The caller holds the SQLite writer lock. A second connection can read every
// committed WAL page while the migration waits for its recovery copy.
function backupBeforeMigration(db: DatabaseSync, fromVersion: string) {
  const file = db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file
  if (typeof file !== 'string' || !file) return
  const dest = file + '.bak-' + encodeURIComponent(fromVersion)
  const dir = mkdtempSync(dest + '.tmp-')
  const staging = join(dir, 'snapshot')
  try {
    if (fromVersion === '0') {
      const reader = new DatabaseSync(file, { readOnly: true })
      try { reader.prepare('VACUUM INTO ?').run(staging) }
      finally { reader.close() }
    } else {
      // The online backup API is async. Store construction and migration are synchronous.
      execFileSync(process.execPath, ['--input-type=module', '-e', `
        import { backup, DatabaseSync } from 'node:sqlite'
        const source = new DatabaseSync(process.argv[1], { readOnly: true })
        try { await backup(source, process.argv[2]) } finally { source.close() }
      `, file, staging])
    }
    chmodSync(staging, 0o600)
    renameSync(staging, dest)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

function bootstrap(db: DatabaseSync, baseSql: string, additions: readonly Migration[]) {
  atomic(db, () => {
    const version = db.prepare('PRAGMA user_version').get()?.user_version
    if (version !== 0 && version !== 1) throw Error('Unsupported legacy database version ' + version)
    const ledger = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='schema_migrations' AND type='table'").get()
    if (ledger) {
      verifyExistingLedger(db)
      if (version !== 1 || !db.prepare('SELECT 1 FROM main.schema_migrations WHERE id=?').get(baseId)) throw Error('Incomplete migration ledger')
      const applied = new Set(db.prepare('SELECT id FROM main.schema_migrations ORDER BY rowid').all().map(row => String(row.id)))
      if (additions.some(spec => !applied.has(spec.id))) {
        backupBeforeMigration(db, [...applied].at(-1)!)
      }
      return
    }
    if (version === 1) verifyLegacy(db, baseSql)
    else if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get()) throw Error('Unversioned nonempty database')
    backupBeforeMigration(db, String(version))
    if (version === 0) db.exec(baseSql)
    db.exec(migrationLedgerSql)
    db.prepare("INSERT INTO main.schema_migrations VALUES (?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))").run(baseId)
  })
}

export function runMigrations(db: DatabaseSync, baseSql: string, additions: readonly Migration[]): void {
  configureConnectionPragmas(db)
  bootstrap(db, baseSql, additions)
  const registry = new Map<string, Migration>()
  for (const spec of additions) {
    if (!spec.id.trim() || spec.id === baseId || registry.has(spec.id)) throw Error('Duplicate or invalid migration ID: ' + spec.id)
    registry.set(spec.id, spec)
  }
  const applied = new Set(db.prepare('SELECT id FROM main.schema_migrations').all().map(row => String(row.id)))
  const ordered: Migration[] = []
  const visiting = new Set<string>()
  function visit(id: string) {
    if (applied.has(id)) return
    const spec = registry.get(id)
    if (!spec) throw Error('Missing migration dependency: ' + id)
    if (visiting.has(id)) throw Error('Migration dependency cycle: ' + id)
    visiting.add(id)
    for (const predecessor of spec.dependsOn ?? []) visit(predecessor)
    visiting.delete(id)
    applied.add(id)
    ordered.push(spec)
  }
  for (const id of [...registry.keys()].sort()) visit(id)
  for (const spec of ordered) {
    if (db.prepare('SELECT 1 FROM main.schema_migrations WHERE id=?').get(spec.id)) continue
    if (spec.disableForeignKeys) {
      db.exec('PRAGMA foreign_keys=OFF')
      try {
        atomic(db, () => {
          if (db.prepare('SELECT 1 FROM main.schema_migrations WHERE id=?').get(spec.id)) return
          if (spec.sql.trim()) db.exec(spec.sql)
          spec.run?.(db)
          const violations = db.prepare('PRAGMA foreign_key_check').all()
          if (violations.length > 0) {
            throw Error(`Foreign key check failed in migration ${spec.id}: ${JSON.stringify(violations[0])}`)
          }
          db.prepare("INSERT INTO main.schema_migrations VALUES (?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))").run(spec.id)
        })
      } finally {
        db.exec('PRAGMA foreign_keys=ON')
        if (db.prepare('PRAGMA foreign_keys').get()?.foreign_keys !== 1) {
          throw Error(`Failed to re-enable SQLite foreign_keys enforcement after migration ${spec.id}`)
        }
      }
    } else {
      atomic(db, () => {
        if (db.prepare('SELECT 1 FROM main.schema_migrations WHERE id=?').get(spec.id)) return
        if (spec.sql.trim()) db.exec(spec.sql)
        spec.run?.(db)
        db.prepare("INSERT INTO main.schema_migrations VALUES (?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))").run(spec.id)
      })
    }
  }
}
