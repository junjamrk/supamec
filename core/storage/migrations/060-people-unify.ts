import type { DatabaseSync } from 'node:sqlite'
import { stableId } from '../record-keys.ts'
import type { Migration } from './runner.ts'

const PEOPLE_COLUMNS = [
  ['team', 'team TEXT'],
  ['pinyin', 'pinyin TEXT'],
  ['surname', 'surname TEXT'],
  ['is_owner', 'is_owner INTEGER NOT NULL DEFAULT 0 CHECK (is_owner IN (0, 1))'],
  ['merged_into', 'merged_into TEXT'],
] as const

const hasTable = (db: DatabaseSync, name: string) =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name))

/**
 * One people view. kb_people_v2 takes over the fields perception's actor roster carried, identities
 * accept `exact_key` provenance (an automatic merge on a shared email, phone, directory id or union id),
 * and the owner-confirmed fuzzy merge queue is gone: a missed merge is accepted, a wrong one is not.
 */
export function ensurePeopleUnified(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(kb_people_v2)').all()
  if (!columns.length) return
  for (const [name, ddl] of PEOPLE_COLUMNS) {
    if (!columns.some(c => c.name === name)) db.exec(`ALTER TABLE kb_people_v2 ADD COLUMN ${ddl}`)
  }
  const identities = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='kb_person_identities'").get()
  const sql = String(identities?.sql ?? '')
  if (sql.includes('account_id') && !sql.includes('exact_key')) {
    db.exec(`
      CREATE TABLE kb_person_identities_060 (
        owner TEXT NOT NULL,
        account_id TEXT NOT NULL,
        network TEXT NOT NULL,
        external_id TEXT NOT NULL,
        person_id TEXT NOT NULL,
        origin_person_id TEXT NOT NULL,
        verified_source TEXT NOT NULL CHECK (verified_source IN ('api_exact','owner_confirmed','exact_key')),
        revoked_at INTEGER,
        PRIMARY KEY (owner, account_id, network, external_id),
        FOREIGN KEY (owner, person_id) REFERENCES kb_people_v2(owner, person_id) ON DELETE CASCADE,
        FOREIGN KEY (owner, origin_person_id) REFERENCES kb_people_v2(owner, person_id) ON DELETE CASCADE
      ) STRICT;
      INSERT INTO kb_person_identities_060
        SELECT owner, account_id, network, external_id, person_id, origin_person_id, verified_source, revoked_at
        FROM kb_person_identities;
      DROP TABLE kb_person_identities;
      ALTER TABLE kb_person_identities_060 RENAME TO kb_person_identities;
      CREATE INDEX IF NOT EXISTS kb_identities_by_person ON kb_person_identities(person_id, revoked_at);
      CREATE INDEX IF NOT EXISTS kb_identities_by_origin ON kb_person_identities(origin_person_id, revoked_at);
    `)
  }
  db.exec('DROP TABLE IF EXISTS kb_person_merge_suggestions')
}

interface ActorRow {
  person_id: string, owner: string, canonical_name: string, aliases_json: string, handles_json: string,
  email: string | null, pinyin: string | null, surname: string | null, team: string | null,
  vip_weight: number, is_owner: number, updated_at: number
}

function parseList(raw: string): string[] {
  try {
    const value: unknown = JSON.parse(raw)
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '') : []
  } catch { return [] }
}

/** Copies perception's actor roster into the people view. A person id another owner holds is skipped. */
function foldActors(db: DatabaseSync): void {
  const writePerson = db.prepare(`
    INSERT INTO kb_people_v2(person_id, owner, display_name, role_summary, vip_weight, page_slug, updated_at,
      team, pinyin, surname, is_owner)
    VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(person_id) DO UPDATE SET
      team = COALESCE(kb_people_v2.team, excluded.team),
      pinyin = COALESCE(kb_people_v2.pinyin, excluded.pinyin),
      surname = COALESCE(kb_people_v2.surname, excluded.surname),
      is_owner = max(kb_people_v2.is_owner, excluded.is_owner)
    WHERE kb_people_v2.owner = excluded.owner
  `)
  const slugOf = db.prepare('SELECT page_slug, display_name FROM kb_people_v2 WHERE owner=? AND person_id=?')
  const writeAlias = hasTable(db, 'kb_people_aliases') ? db.prepare(`
    INSERT INTO kb_people_aliases(alias_id, owner, open_id, canonical_name, alias, source_ref, confidence, updated_at)
    VALUES (?, ?, ?, ?, ?, 'perception:actor', 1.0, ?)
    ON CONFLICT(owner, open_id, alias) DO NOTHING
  `) : null
  const writeEmail = db.prepare(`
    INSERT INTO kb_person_identities(owner, account_id, network, external_id, person_id, origin_person_id, verified_source)
    VALUES (?, '', 'key:email', ?, ?, ?, 'api_exact')
    ON CONFLICT(owner, account_id, network, external_id) DO NOTHING
  `)
  for (const actor of db.prepare('SELECT * FROM actors').all() as unknown as ActorRow[]) {
    writePerson.run(actor.person_id, actor.owner, actor.canonical_name, actor.vip_weight, `people/${actor.person_id}`,
      new Date(actor.updated_at).toISOString(), actor.team, actor.pinyin, actor.surname, actor.is_owner)
    const person = slugOf.get(actor.owner, actor.person_id)
    if (!person) continue
    const key = String(person.page_slug).slice('people/'.length)
    for (const alias of new Set([...parseList(actor.aliases_json), ...parseList(actor.handles_json)].map(a => a.trim()))) {
      writeAlias?.run(stableId('pal', [actor.owner, key, alias]), actor.owner, key, String(person.display_name), alias, actor.updated_at)
    }
    const email = actor.email?.trim().toLowerCase()
    if (email && email.includes('@')) writeEmail.run(actor.owner, email, actor.person_id, actor.person_id)
  }
}

export const peopleUnifyMigration: Migration = {
  id: '060-people-unify',
  dependsOn: ['052-owner-identities'],
  sql: '',
  run(db) {
    ensurePeopleUnified(db)
    if (hasTable(db, 'actors') && hasTable(db, 'kb_people_v2')) foldActors(db)
    db.exec('DROP TABLE IF EXISTS actors; DROP TABLE IF EXISTS actors_052;')
    if (hasTable(db, 'kb_people_v2')) {
      // An earlier owner-confirmed merge moved every identity away: record it as a merge.
      db.exec(`
        UPDATE kb_people_v2 SET merged_into = (
          SELECT i.person_id FROM kb_person_identities i
          WHERE i.owner = kb_people_v2.owner AND i.origin_person_id = kb_people_v2.person_id
            AND i.person_id <> i.origin_person_id AND i.revoked_at IS NULL LIMIT 1)
        WHERE merged_into IS NULL
          AND EXISTS (SELECT 1 FROM kb_person_identities m WHERE m.owner = kb_people_v2.owner
            AND m.origin_person_id = kb_people_v2.person_id AND m.person_id <> m.origin_person_id AND m.revoked_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM kb_person_identities s WHERE s.owner = kb_people_v2.owner
            AND s.person_id = kb_people_v2.person_id AND s.revoked_at IS NULL)
      `)
    }
    if (hasTable(db, 'learning_proposals')) db.prepare("DELETE FROM learning_proposals WHERE kind = 'person_merge'").run()
  },
}
