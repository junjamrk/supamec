import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'

// A legacy native id has no trustworthy tenant or account. Keep its old network
// and leave the account empty until a caller supplies an explicit scoped link.
export function ensureOwnerIdentities(db: DatabaseSync): void {
  const identities = db.prepare('PRAGMA table_info(kb_person_identities)').all()
  if (identities.length && !identities.some(c => c.name === 'account_id')) {
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS kb_people_owner_person ON kb_people_v2(owner, person_id);
      CREATE TABLE kb_person_identities_052 (
        owner TEXT NOT NULL,
        account_id TEXT NOT NULL,
        network TEXT NOT NULL,
        external_id TEXT NOT NULL,
        person_id TEXT NOT NULL,
        origin_person_id TEXT NOT NULL,
        verified_source TEXT NOT NULL CHECK (verified_source IN ('api_exact','owner_confirmed')),
        revoked_at INTEGER,
        PRIMARY KEY (owner, account_id, network, external_id),
        FOREIGN KEY (owner, person_id) REFERENCES kb_people_v2(owner, person_id) ON DELETE CASCADE,
        FOREIGN KEY (owner, origin_person_id) REFERENCES kb_people_v2(owner, person_id) ON DELETE CASCADE
      ) STRICT;
      INSERT INTO kb_person_identities_052
        SELECT p.owner, '', i.network, i.external_id, i.person_id, i.person_id, i.verified_source, NULL
        FROM kb_person_identities i LEFT JOIN kb_people_v2 p ON p.person_id = i.person_id;
      DROP TABLE kb_person_identities;
      ALTER TABLE kb_person_identities_052 RENAME TO kb_person_identities;
      CREATE INDEX kb_identities_by_person ON kb_person_identities(person_id, revoked_at);
      CREATE INDEX kb_identities_by_origin ON kb_person_identities(origin_person_id, revoked_at);
    `)
  }
}

export const ownerIdentitiesMigration: Migration = {
  id: '052-owner-identities',
  dependsOn: ['051-real-flow-mailbox-delegation-and-provenance'],
  sql: '',
  run(db) {
    ensureOwnerIdentities(db)
    if (db.prepare('PRAGMA table_info(actors)').all().some(c => c.name === 'owner' && c.pk === 0)) {
      db.exec(`
        CREATE TABLE actors_052 (
          person_id TEXT NOT NULL, owner TEXT NOT NULL, canonical_name TEXT NOT NULL,
          aliases_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(aliases_json)),
          handles_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(handles_json)),
          email TEXT, pinyin TEXT, surname TEXT, team TEXT, vip_weight REAL NOT NULL DEFAULT 1.0,
          is_owner INTEGER NOT NULL DEFAULT 0 CHECK (is_owner IN (0, 1)), updated_at INTEGER NOT NULL,
          PRIMARY KEY(owner, person_id)
        ) STRICT;
        INSERT INTO actors_052 SELECT person_id, owner, canonical_name, aliases_json, handles_json,
          email, pinyin, surname, team, vip_weight, is_owner, updated_at FROM actors;
        DROP TABLE actors;
        ALTER TABLE actors_052 RENAME TO actors;
      `)
    }
  },
}
