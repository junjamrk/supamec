import type { DatabaseSync } from 'node:sqlite'

const migrations = [`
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
`]

export function migrate(db: DatabaseSync) {
  db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE')
  try {
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version)
    if (version > migrations.length) throw new Error(`Unsupported database version ${version}`)
    for (let n = version; n < migrations.length; n++) {
      db.exec(migrations[n]!)
      db.exec(`PRAGMA user_version=${n + 1}`)
    }
    db.exec('COMMIT')
  } catch (e) { db.exec('ROLLBACK'); throw e }
}
