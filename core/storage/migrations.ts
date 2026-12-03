import { DatabaseSync } from 'node:sqlite'

export type Migration = { id: string, dependsOn?: readonly string[], sql: string }
const baseId = '001-core'

function atomic<T>(db: DatabaseSync, body: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try { const value = body(); db.exec('COMMIT'); return value }
  catch (error) { db.exec('ROLLBACK'); throw error }
}

// T1 had no ledger. Only adopt an existing database that actually contains the frozen T1 schema.
function verifyLegacy(db: DatabaseSync, baseSql: string) {
  const reference = new DatabaseSync(':memory:')
  try {
    reference.exec(baseSql)
    const lookup = db.prepare('SELECT sql FROM sqlite_schema WHERE type=? AND name=?')
    for (const row of reference.prepare("SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'").all()) {
      const existing = lookup.get(row.type!, row.name!)
      if (!existing || existing.sql !== row.sql) throw Error('Incompatible v1 schema: ' + row.name)
    }
  } finally { reference.close() }
}

function bootstrap(db: DatabaseSync, baseSql: string) {
  atomic(db, () => {
    const version = db.prepare('PRAGMA user_version').get()?.user_version
    if (version !== 0 && version !== 1) throw Error('Unsupported legacy database version ' + version)
    const ledger = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='schema_migrations' AND type='table'").get()
    if (ledger) {
      if (version !== 1 || !db.prepare('SELECT 1 FROM schema_migrations WHERE id=?').get(baseId)) throw Error('Incomplete migration ledger')
      return
    }
    if (version === 1) verifyLegacy(db, baseSql)
    else {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get()) throw Error('Unversioned nonempty database')
      db.exec(baseSql)
    }
    db.exec('CREATE TABLE schema_migrations(id TEXT PRIMARY KEY, applied_at TEXT NOT NULL); PRAGMA user_version=1')
    db.prepare("INSERT INTO schema_migrations VALUES (?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))").run(baseId)
  })
}

export function runMigrations(db: DatabaseSync, baseSql: string, additions: readonly Migration[]): void {
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL')
  bootstrap(db, baseSql)
  const registry = new Map<string, Migration>()
  for (const spec of additions) {
    if (!spec.id.trim() || spec.id === baseId || registry.has(spec.id)) throw Error('Duplicate or invalid migration ID: ' + spec.id)
    registry.set(spec.id, spec)
  }
  const applied = new Set(db.prepare('SELECT id FROM schema_migrations').all().map(row => String(row.id)))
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
  for (const spec of ordered) atomic(db, () => {
    if (db.prepare('SELECT 1 FROM schema_migrations WHERE id=?').get(spec.id)) return
    db.exec(spec.sql)
    db.prepare("INSERT INTO schema_migrations VALUES (?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))").run(spec.id)
  })
}
