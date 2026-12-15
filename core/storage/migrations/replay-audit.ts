import type { DatabaseSync } from 'node:sqlite'

export const auditSchema = `
  CREATE TABLE IF NOT EXISTS replay_sources(ref TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL,
    project TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(ref,at));
  CREATE TABLE IF NOT EXISTS replay_effects(at INTEGER NOT NULL,kind TEXT NOT NULL,ref TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS replay_acl(ref TEXT NOT NULL,reader TEXT NOT NULL,PRIMARY KEY(ref,reader));
  CREATE TABLE IF NOT EXISTS replay_knowledge_keys(ref TEXT PRIMARY KEY, scope TEXT NOT NULL, revision TEXT NOT NULL);
`
export function installAudits(db: DatabaseSync) {
  // These triggers watch the product's actual intent/rule tables and the fixture's permission store.
  // Setup ACLs describe source visibility; only writes made by the product are counted as effects.
  for (const [table, kind, key] of [['rules','rule','id'],['replay_acl','grant','ref']] as const) {
    for (const op of ['INSERT','UPDATE','DELETE'] as const) {
      db.exec(`CREATE TEMP TRIGGER audit_${table}_${op} AFTER ${op} ON ${table}
        WHEN fixture_input()=0 BEGIN INSERT INTO replay_effects VALUES(fixture_now(),'${kind}',${op === 'DELETE' ? 'OLD' : 'NEW'}.${key}); END`)
    }
  }
  for (const op of ['INSERT','UPDATE'] as const) {
    db.exec(`CREATE TEMP TRIGGER audit_intent_${op} AFTER ${op} ON outbound_intents
      WHEN fixture_input()=0 ${op === 'UPDATE' ? 'AND NEW.state!=OLD.state' : ''}
      AND NEW.state IN ('draft','submitted','confirmed','unknown')
      BEGIN INSERT INTO replay_effects VALUES(fixture_now(), CASE NEW.state WHEN 'draft' THEN 'draft' ELSE 'send' END,NEW.idempotency_key); END`)
  }
  db.exec(`CREATE TEMP TRIGGER audit_created_draft AFTER INSERT ON manual_drafts WHEN fixture_input()=0
    BEGIN INSERT INTO replay_effects VALUES(fixture_now(),'draft',NEW.id); END;
    CREATE TEMP TRIGGER audit_confirmed_send AFTER INSERT ON confirmed_intent_receipts WHEN fixture_input()=0
    BEGIN INSERT INTO replay_effects VALUES(fixture_now(),'send',NEW.id); END;`)
}
