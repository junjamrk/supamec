import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { it, type TestContext } from 'node:test'
import { migrate } from '../storage/migrate.ts'

// Frozen v1 DDL from b738c1c. The legacy input must stay independent of the new bootstrap.
const legacyV1 = `
  CREATE TABLE conversations (ref TEXT PRIMARY KEY, data TEXT NOT NULL,
    source_updated_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
  CREATE TABLE participants (ref TEXT PRIMARY KEY, data TEXT NOT NULL,
    source_updated_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
  CREATE TABLE stream_alias (alias TEXT PRIMARY KEY, canonical TEXT NOT NULL REFERENCES conversations(ref),
    source_updated_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
  CREATE INDEX canonical_stream ON stream_alias(canonical, alias);
  CREATE TABLE cursors (connector TEXT NOT NULL, stream TEXT NOT NULL, cursor TEXT,
    source_updated_at TEXT NOT NULL, recorded_at TEXT NOT NULL, PRIMARY KEY(connector, stream));
  CREATE TABLE gaps (connector TEXT NOT NULL, stream TEXT NOT NULL, occurred_at TEXT NOT NULL,
    until_at TEXT NOT NULL, reason TEXT NOT NULL, recorded_at TEXT NOT NULL,
    PRIMARY KEY(connector, stream, occurred_at, until_at, reason));

  CREATE TABLE events (id TEXT PRIMARY KEY, stream TEXT NOT NULL, kind TEXT NOT NULL,
    data TEXT NOT NULL, plain_text TEXT NOT NULL, occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
  CREATE INDEX stream_messages ON events(stream, kind, occurred_at DESC, id DESC);
  CREATE VIRTUAL TABLE events_fts USING fts5(plain_text, occurred_at UNINDEXED, recorded_at UNINDEXED,
    content='events', content_rowid='rowid', tokenize='trigram');
  CREATE TRIGGER index_event AFTER INSERT ON events BEGIN
    INSERT INTO events_fts(rowid, plain_text, occurred_at, recorded_at)
      VALUES (new.rowid, new.plain_text, new.occurred_at, new.recorded_at);
  END;

  CREATE TABLE observations (id INTEGER PRIMARY KEY, entity_key TEXT NOT NULL, data TEXT NOT NULL,
    occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
  CREATE INDEX observation_history ON observations(entity_key, occurred_at DESC, id DESC);
  CREATE TABLE entities (entity_key TEXT PRIMARY KEY, confirmed_id INTEGER NOT NULL REFERENCES observations(id),
    last_confirmed_at TEXT NOT NULL, last_changed_at TEXT NOT NULL, source_updated_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
  CREATE TABLE capability_runs (id INTEGER PRIMARY KEY, capability TEXT NOT NULL, query TEXT NOT NULL, data TEXT NOT NULL,
    occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
  CREATE INDEX recent_runs ON capability_runs(capability, query, id DESC);

  CREATE TABLE obligations (id TEXT PRIMARY KEY, entity_key TEXT NOT NULL, state TEXT NOT NULL,
    data TEXT NOT NULL, source_updated_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
  CREATE TABLE obligation_history (id INTEGER PRIMARY KEY, obligation_id TEXT NOT NULL REFERENCES obligations(id),
    data TEXT NOT NULL, occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL, UNIQUE(obligation_id, data));
  CREATE TABLE outbound_intents (idempotency_key TEXT PRIMARY KEY, state TEXT NOT NULL, data TEXT NOT NULL,
    occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
  CREATE TABLE episodes (id TEXT PRIMARY KEY, data TEXT NOT NULL, occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
  CREATE TABLE rules (id TEXT PRIMARY KEY, data TEXT NOT NULL, source_updated_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
  CREATE TABLE facts (id TEXT PRIMARY KEY, data TEXT NOT NULL, source_updated_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
  PRAGMA user_version=1;
`

type Migration = { id: string, dependsOn?: readonly string[], sql: string }
const apply: (db: DatabaseSync, additional?: readonly Migration[]) => void = migrate

function openFile(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'aiu-core-migration-'))
  const path = join(directory, 'state.sqlite')
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return path
}

function hasTable(db: DatabaseSync, name: string) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name))
}

function ids(db: DatabaseSync) {
  assert.ok(hasTable(db, 'schema_migrations'), 'migrate must create the applied migration ID registry')
  return db.prepare('SELECT id FROM schema_migrations ORDER BY id').all().map(row => row.id)
}

it('initializes WAL on disk and enables foreign keys and NORMAL sync on every opening connection', t => {
  const path = openFile(t)
  for (let i = 0; i < 2; i++) {
    const db = new DatabaseSync(path)
    try {
      db.exec('PRAGMA foreign_keys=OFF; PRAGMA synchronous=FULL')
      apply(db)
      assert.equal(db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal')
      assert.equal(db.prepare('PRAGMA synchronous').get()?.synchronous, 1)
      assert.equal(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1)
      assert.equal(ids(db).filter(id => id === '001-core').length, 1)
    } finally { db.close() }
  }
})

it('adopts a pre-registry v1 file and preserves its archived row and FTS lookup after reopen', t => {
  const path = openFile(t)
  const old = new DatabaseSync(path)
  try {
    old.exec(legacyV1)
    old.prepare('INSERT INTO events VALUES (?,?,?,?,?,?,?)').run(
      'old-event', 'synthetic-stream', 'message.created', '{}', 'migration-check',
      '2030-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z')
  } finally { old.close() }
  for (let i = 0; i < 2; i++) {
    const db = new DatabaseSync(path)
    try {
      apply(db)
      assert.ok(ids(db).includes('001-core'))
      assert.equal(db.prepare('SELECT plain_text FROM events WHERE id=?').get('old-event')?.plain_text, 'migration-check')
      assert.equal(db.prepare('SELECT count(*) n FROM events_fts WHERE events_fts MATCH ?').get('migration')?.n, 1)
    } finally { db.close() }
  }
})

it('rejects a legacy v1 marker without the required event table', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(legacyV1)
    db.exec('DROP TABLE events')
    assert.throws(() => apply(db), 'missing legacy archive must prevent adoption')
    if (hasTable(db, 'schema_migrations')) assert.ok(!ids(db).includes('001-core'))
  } finally { db.close() }
})

it('backs up a WAL database before pending migrations and skips backups on a no-op', t => {
  const path = openFile(t)
  const db = new DatabaseSync(path)
  t.after(() => db.close())
  apply(db)
  assert.ok(existsSync(path + '.bak-0'))
  db.exec("INSERT INTO episodes VALUES ('original','{}','now','now')")
  const next = { id: '002-fixture', sql: "DELETE FROM episodes" }
  apply(db, [next])
  const snapshotPath = path + '.bak-001-core'
  const snapshot = new DatabaseSync(snapshotPath, { readOnly: true })
  try {
    assert.deepEqual(ids(snapshot), ['001-core'])
    assert.equal(snapshot.prepare('SELECT COUNT(*) AS n FROM episodes').get()?.n, 1)
    assert.equal(snapshot.prepare('PRAGMA quick_check').get()?.quick_check, 'ok')
    assert.equal(statSync(snapshotPath).mode & 0o077, 0)
  } finally { snapshot.close() }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM episodes').get()?.n, 0)
  const files = readdirSync(join(path, '..')).sort()
  apply(db, [next])
  assert.deepEqual(readdirSync(join(path, '..')).sort(), files)
})

it('leaves the source untouched when a migration backup cannot be published', t => {
  const path = openFile(t)
  const db = new DatabaseSync(path)
  t.after(() => db.close())
  apply(db)
  mkdirSync(path + '.bak-001-core')
  assert.throws(() => apply(db, [{ id: '002-fixture', sql: 'DROP TABLE episodes' }]))
  assert.ok(hasTable(db, 'episodes'))
  assert.deepEqual(ids(db), ['001-core'])
})

it('applies a newly registered lower ID after a higher ID, honors declared dependencies and skips completed work', () => {
  const db = new DatabaseSync(':memory:')
  const early = { id: '008-fixture', dependsOn: ['001-core'], sql: 'CREATE TABLE fixture_log (name TEXT PRIMARY KEY)' }
  const later = { id: '002-fixture', dependsOn: ['001-core'], sql: 'CREATE TABLE fixture_label (name TEXT PRIMARY KEY)' }
  const dependent = { id: '009-fixture', dependsOn: [early.id, later.id], sql: "INSERT INTO fixture_label VALUES ('applied'); INSERT INTO fixture_log SELECT name FROM fixture_label" }
  try {
    apply(db, [early])
    assert.ok(ids(db).includes(early.id))
    apply(db, [dependent, early, later])
    apply(db, [later, dependent, early])
    assert.deepEqual(ids(db).filter(id => String(id).endsWith('-fixture')), [later.id, early.id, dependent.id])
    assert.equal(db.prepare('SELECT count(*) n FROM fixture_log').get()?.n, 1)
  } finally { db.close() }
})

it('rejects a migration whose prerequisite does not exist', () => {
  const db = new DatabaseSync(':memory:')
  try {
    apply(db)
    assert.throws(() => apply(db, [{ id: '009-fixture', dependsOn: ['008-missing'], sql: 'CREATE TABLE orphan (id INTEGER)' }]))
    assert.ok(!hasTable(db, 'orphan'))
    assert.ok(!ids(db).includes('009-fixture'))
  } finally { db.close() }
})

it('rolls back only the failing DDL and its ID together and can retry that ID after a fix', () => {
  const db = new DatabaseSync(':memory:')
  const good = { id: '002-fixture', dependsOn: ['001-core'], sql: 'CREATE TABLE fixture_good (id INTEGER)' }
  const bad = { id: '008-fixture', dependsOn: [good.id], sql: 'CREATE TABLE fixture_partial (id INTEGER); INSERT INTO absent_table VALUES (1)' }
  try {
    apply(db)
    assert.throws(() => apply(db, [good, bad]))
    assert.ok(ids(db).includes(good.id))
    assert.ok(hasTable(db, 'fixture_good'))
    assert.ok(!ids(db).includes(bad.id))
    assert.ok(!hasTable(db, 'fixture_partial'))
    apply(db, [good, { ...bad, sql: 'CREATE TABLE fixture_partial (id INTEGER)' }])
    assert.ok(hasTable(db, 'fixture_partial'))
    assert.ok(ids(db).includes(bad.id))
  } finally { db.close() }
})

it('keeps a longer host busy timeout and rejects corrupt ledgers before executing new migrations', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA busy_timeout=12345')
    apply(db)
    assert.equal(db.prepare('PRAGMA busy_timeout').get()?.timeout,12345)
    db.exec('ALTER TABLE schema_migrations RENAME TO original_ledger; CREATE TABLE schema_migrations(id TEXT); INSERT INTO schema_migrations VALUES (\'001-core\')')
    assert.throws(() => apply(db,[{id:'011-test',sql:'CREATE TABLE should_not_exist(id INTEGER)'}]), /ledger/i)
    assert.equal(hasTable(db,'should_not_exist'),false)
  } finally { db.close() }
})
