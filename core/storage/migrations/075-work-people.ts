import type { Migration } from './runner.ts'

const revisions = ['kb_people_v2', 'kb_person_identities', 'kb_people_aliases', 'work_person_evidence'].flatMap(table =>
  (table === 'work_person_evidence' ? ['INSERT'] : ['INSERT', 'UPDATE', 'DELETE']).map(op => `
    CREATE TRIGGER IF NOT EXISTS people_revision_${table}_${op}
    AFTER ${op} ON ${table} BEGIN
      INSERT INTO work_people_revisions(owner, revision) VALUES (${op === 'DELETE' ? 'OLD' : 'NEW'}.owner, 1)
      ON CONFLICT(owner) DO UPDATE SET revision = revision + 1;
    END;
  `)).join('')

export const workPeopleMigration: Migration = {
  id: '075-work-people',
  dependsOn: ['060-people-unify'],
  sql: `
    CREATE TABLE IF NOT EXISTS work_person_evidence (
      seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, person_id TEXT NOT NULL, event_key TEXT NOT NULL,
      at INTEGER NOT NULL, direction TEXT NOT NULL CHECK(direction IN ('inbound','outbound')),
      UNIQUE (owner, person_id, event_key),
      FOREIGN KEY (owner, person_id) REFERENCES kb_people_v2(owner, person_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS work_person_history ON work_person_evidence(owner, person_id, seq);
    CREATE TRIGGER IF NOT EXISTS work_evidence_once BEFORE INSERT ON work_person_evidence
      WHEN EXISTS (SELECT 1 FROM work_person_evidence
        WHERE seq=NEW.seq OR (owner=NEW.owner AND person_id=NEW.person_id AND event_key=NEW.event_key))
      BEGIN SELECT RAISE(IGNORE); END;
    CREATE TRIGGER IF NOT EXISTS work_evidence_keep BEFORE DELETE ON work_person_evidence
      BEGIN SELECT RAISE(ABORT, 'Person evidence is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS work_evidence_immutable BEFORE UPDATE ON work_person_evidence
      BEGIN SELECT RAISE(ABORT, 'Person evidence is append-only'); END;
    CREATE TABLE IF NOT EXISTS work_people_revisions (
      owner TEXT PRIMARY KEY, revision INTEGER NOT NULL
    ) STRICT;
    ${revisions}
  `,
}
