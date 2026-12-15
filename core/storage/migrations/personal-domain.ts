import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'

export const signalMigration: Migration = {
  id: '002-signals',
  dependsOn: ['001-core'],
  sql: `
  CREATE TABLE signals(id TEXT PRIMARY KEY,kind TEXT NOT NULL,category TEXT,entity_key TEXT NOT NULL,
    data TEXT NOT NULL,occurred_at TEXT NOT NULL,recorded_at TEXT NOT NULL);
  CREATE INDEX signals_entity ON signals(entity_key);
  CREATE TABLE signal_events(signal_id TEXT NOT NULL REFERENCES signals(id),event TEXT NOT NULL REFERENCES events(id),
    PRIMARY KEY(signal_id,event));
  CREATE INDEX signals_by_event ON signal_events(event);
  CREATE TABLE personal_source_reads(id INTEGER PRIMARY KEY, owner TEXT NOT NULL, project TEXT NOT NULL,
    capability TEXT NOT NULL,entity_key TEXT NOT NULL,occurred_at TEXT NOT NULL,recorded_at TEXT NOT NULL);
  CREATE INDEX personal_read_version ON personal_source_reads(owner,project,capability,entity_key,occurred_at DESC,id DESC);`,
}

export const intentMigration: Migration = {
  id: '005-intents',
  dependsOn: ['001-core'],
  sql: `
    CREATE TABLE manual_drafts (
      owner TEXT NOT NULL, id TEXT NOT NULL, project TEXT NOT NULL, original TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(owner,id)
    );
    CREATE TABLE manual_draft_refs (
      owner TEXT NOT NULL, project TEXT NOT NULL, ref TEXT NOT NULL, draft_id TEXT NOT NULL,
      PRIMARY KEY(owner,project,ref,draft_id), FOREIGN KEY(owner,draft_id) REFERENCES manual_drafts(owner,id)
    );
    CREATE TABLE manual_draft_history (
      seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, id TEXT NOT NULL, recorded_at INTEGER NOT NULL,
      needs_review INTEGER NOT NULL, data TEXT NOT NULL, FOREIGN KEY(owner,id) REFERENCES manual_drafts(owner,id)
    );
    CREATE INDEX manual_draft_as_of ON manual_draft_history(owner,id,recorded_at DESC,seq DESC);
    CREATE TABLE retired_draft_knowledge (
      owner TEXT NOT NULL, project TEXT NOT NULL, ref TEXT NOT NULL, recorded_at INTEGER NOT NULL,
      PRIMARY KEY(owner,project,ref)
    );
    CREATE TABLE confirmed_intent_receipts (
      owner TEXT NOT NULL, project TEXT NOT NULL, id TEXT NOT NULL, receipt TEXT NOT NULL,
      recorded_at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(owner,id), UNIQUE(owner,project,receipt)
    );
    CREATE INDEX confirmed_intents_as_of ON confirmed_intent_receipts(owner,recorded_at);
  `,
}

export const notificationMigration: Migration = {
  id: '006-notifications',
  dependsOn: ['001-core'],
  sql: `
    CREATE TABLE push_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, owner TEXT NOT NULL,
      decision_id INTEGER NOT NULL, dedupe_key TEXT NOT NULL, data TEXT NOT NULL,
      UNIQUE(owner,dedupe_key), UNIQUE(owner,decision_id)
    );
    CREATE INDEX push_log_owner_cursor ON push_log(owner,seq);
  `,
}

export const knowledgeMigration: Migration = {
  id: '008-knowledge',
  dependsOn: ['001-core'],
  sql: `
    CREATE TABLE knowledge_claims (
      id TEXT NOT NULL, revision INTEGER NOT NULL, owner TEXT NOT NULL, project TEXT NOT NULL,
      subject TEXT NOT NULL, recorded_at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (id, revision)
    );
    CREATE INDEX knowledge_scope ON knowledge_claims(owner, project, subject, recorded_at);
    CREATE TABLE claim_sources (
      claim_id TEXT NOT NULL, revision INTEGER NOT NULL, ref TEXT NOT NULL, source_version TEXT NOT NULL,
      anchor TEXT NOT NULL, PRIMARY KEY (claim_id, revision, ref, source_version, anchor),
      FOREIGN KEY (claim_id, revision) REFERENCES knowledge_claims(id, revision)
    );`,
}

export const watchMigration: Migration = {
  id: '009-watch',
  dependsOn: ['008-knowledge'],
  sql: `
    CREATE TABLE watches (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, project TEXT NOT NULL, data TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0, changed_at INTEGER
    );
    CREATE TABLE watch_dependencies (
      watch_id TEXT NOT NULL REFERENCES watches(id), owner TEXT NOT NULL, project TEXT NOT NULL,
      kind TEXT NOT NULL, ref TEXT NOT NULL, PRIMARY KEY(watch_id,kind,ref)
    );
    CREATE INDEX watch_by_dependency ON watch_dependencies(owner,project,kind,ref);
    CREATE TABLE wake_jobs (
      id INTEGER PRIMARY KEY, watch_id TEXT NOT NULL REFERENCES watches(id), generation INTEGER NOT NULL,
      kind TEXT NOT NULL, trigger_ref TEXT NOT NULL, run_at INTEGER NOT NULL, queued_at INTEGER NOT NULL, finished_at INTEGER,
      status TEXT NOT NULL, UNIQUE(watch_id,kind,trigger_ref)
    );
    CREATE INDEX wake_jobs_due ON wake_jobs(status,run_at);
    CREATE TABLE decisions (
      id INTEGER PRIMARY KEY, watch_id TEXT NOT NULL REFERENCES watches(id), job_id INTEGER NOT NULL UNIQUE REFERENCES wake_jobs(id),
      generation INTEGER NOT NULL, as_of INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE INDEX decisions_by_watch ON decisions(watch_id,as_of,id);
    CREATE TABLE watch_owner_outputs (
      decision_id INTEGER PRIMARY KEY REFERENCES decisions(id), watch_id TEXT NOT NULL REFERENCES watches(id),
      generation INTEGER NOT NULL, status TEXT NOT NULL, receipt TEXT
    );
    CREATE UNIQUE INDEX watch_owner_once ON watch_owner_outputs(watch_id) WHERE status IN ('pending','delivered');
  `,
}

export const documentMigration: Migration = {
  id: '013-project-documents',
  dependsOn: ['008-knowledge'],
  sql: `
  CREATE TABLE project_documents(
    claim_id TEXT PRIMARY KEY, candidate_id TEXT NOT NULL UNIQUE, owner TEXT NOT NULL, scope TEXT NOT NULL,
    source_version TEXT NOT NULL, authority TEXT NOT NULL, readable INTEGER, grant_generation INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE document_editions(
    id INTEGER PRIMARY KEY, binding TEXT NOT NULL REFERENCES project_documents(claim_id), source_version TEXT NOT NULL,
    authority TEXT NOT NULL, recorded_at INTEGER NOT NULL, outcome TEXT NOT NULL, claim_id TEXT, revision INTEGER, excerpt TEXT,
    UNIQUE(claim_id,revision),
    FOREIGN KEY(claim_id,revision) REFERENCES knowledge_claims(id,revision));`,
}

export const personalMigrations: readonly Migration[] = [
  intentMigration,
  notificationMigration,
  knowledgeMigration,
  watchMigration,
  documentMigration,
  {
    id: '009-watch-inputs',
    dependsOn: [knowledgeMigration.id, watchMigration.id],
    sql: `
    CREATE TABLE watch_observations(owner TEXT NOT NULL,project TEXT NOT NULL,entity TEXT NOT NULL,ref TEXT NOT NULL,
      observed_at INTEGER NOT NULL,recorded_at INTEGER NOT NULL,data TEXT NOT NULL, PRIMARY KEY(owner,project,entity,ref,recorded_at));
    CREATE INDEX watch_observation_time ON watch_observations(owner,project,entity,observed_at DESC,recorded_at DESC);
    CREATE TABLE decision_inputs(decision_id INTEGER PRIMARY KEY REFERENCES decisions(id),owner TEXT NOT NULL,data TEXT NOT NULL);`,
  },
  {
    id: '010-knowledge-boundaries',
    dependsOn: [knowledgeMigration.id],
    sql: `
    CREATE TABLE knowledge_boundaries(owner TEXT NOT NULL, project TEXT NOT NULL, subject TEXT NOT NULL, boundary_at INTEGER NOT NULL,
      PRIMARY KEY(owner,project,subject,boundary_at));
    CREATE INDEX knowledge_boundaries_due ON knowledge_boundaries(owner,boundary_at);
    INSERT OR IGNORE INTO knowledge_boundaries SELECT owner,project,subject,json_extract(data,'$.validFrom') FROM knowledge_claims
      WHERE json_extract(data,'$.validFrom')>recorded_at AND json_extract(data,'$.status')!='candidate';
    INSERT OR IGNORE INTO knowledge_boundaries SELECT owner,project,subject,json_extract(data,'$.validTo') FROM knowledge_claims
      WHERE json_extract(data,'$.validTo')>recorded_at AND json_extract(data,'$.status')!='candidate';`,
  },
  {
    id: '011-owner-corrections',
    dependsOn: ['010-knowledge-boundaries'],
    sql: `
    CREATE TABLE owner_corrections(owner TEXT NOT NULL, request_id TEXT NOT NULL, claim_id TEXT NOT NULL,
      base_revision INTEGER NOT NULL, value TEXT NOT NULL, revision INTEGER NOT NULL, impact TEXT NOT NULL,
      PRIMARY KEY(owner, request_id), FOREIGN KEY(claim_id,revision) REFERENCES knowledge_claims(id,revision));`,
  },
]

export const contextMigration: Migration = {
  id: '012-message-context',
  dependsOn: ['009-watch'],
  sql: `
  CREATE TABLE message_receipts(event TEXT NOT NULL REFERENCES events(id),connector TEXT NOT NULL,session_owner TEXT NOT NULL,own INTEGER NOT NULL CHECK(own IN (0,1)),
    PRIMARY KEY(event,connector,session_owner));
  CREATE TABLE account_checkpoints(connector TEXT NOT NULL,session_owner TEXT NOT NULL,storage_key TEXT NOT NULL UNIQUE,
    PRIMARY KEY(connector,session_owner));
  CREATE TABLE account_labels(connector TEXT NOT NULL,session_owner TEXT NOT NULL,ref TEXT NOT NULL,label TEXT NOT NULL,
    PRIMARY KEY(connector,session_owner,ref));
  CREATE TABLE message_withdrawals(target TEXT NOT NULL,stream TEXT NOT NULL,PRIMARY KEY(target,stream));
  INSERT OR IGNORE INTO message_withdrawals SELECT COALESCE(json_extract(data,'$.target'),
    CASE WHEN kind='message.recalled' AND id LIKE 'ref:feishu/%' AND substr(id,-11)='%23recalled'
      THEN substr(id,1,length(id)-11) ELSE id END),stream FROM events WHERE kind IN ('message.recalled','message.edited');
  CREATE TABLE decision_evidence(ref TEXT NOT NULL,decision INTEGER NOT NULL REFERENCES decisions(id),PRIMARY KEY(ref,decision));
  INSERT OR IGNORE INTO decision_evidence SELECT j.value,d.id FROM decisions d,json_each(d.data,'$.evidenceRefs') j;
  CREATE TRIGGER index_decision_evidence AFTER INSERT ON decisions BEGIN
    INSERT OR IGNORE INTO decision_evidence SELECT value,NEW.id FROM json_each(NEW.data,'$.evidenceRefs'); END;`,
}

export const evidenceMigration: Migration = {
  id: '014-private-evidence',
  dependsOn: [signalMigration.id],
  sql: `
  CREATE TABLE private_evidence(read_id INTEGER PRIMARY KEY REFERENCES personal_source_reads(id),
    contract TEXT NOT NULL, grant_digest TEXT NOT NULL, fields TEXT NOT NULL);`,
}

export const discoveryMigration: Migration = {
  id: '015-private-discovery',
  dependsOn: ['009-watch'],
  sql: `
  CREATE TABLE private_discovery_members(binding TEXT NOT NULL,owner TEXT NOT NULL,project TEXT NOT NULL,entity TEXT NOT NULL,
    listed INTEGER NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(binding,owner,project,entity));`,
}

export const discoveryHints: Migration = {
  id: '016-discovery-hints',
  dependsOn: [discoveryMigration.id],
  sql: `
  CREATE TABLE private_discovery_hints(owner TEXT NOT NULL,binding TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(owner,binding));`,
}

export const responsibilityMigration: Migration = {
  id: '017-personal-obligations',
  dependsOn: ['014-private-evidence', '015-private-discovery'],
  sql: `
  CREATE TABLE personal_obligations(id TEXT PRIMARY KEY, owner TEXT NOT NULL, project TEXT NOT NULL,
    capability TEXT NOT NULL, entity TEXT NOT NULL, type TEXT NOT NULL, phase TEXT NOT NULL, revision INTEGER NOT NULL,
    ticket INTEGER NOT NULL, changed TEXT NOT NULL, read_id INTEGER NOT NULL REFERENCES private_evidence(read_id), data TEXT NOT NULL);
  CREATE INDEX personal_obligations_scope ON personal_obligations(owner,phase,changed);
  CREATE TABLE responsibility_rechecks(binding TEXT NOT NULL,owner TEXT NOT NULL,project TEXT NOT NULL,entity TEXT NOT NULL,
    revision INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(binding,owner,project,entity));
  CREATE TABLE responsibility_requests(owner TEXT NOT NULL,project TEXT NOT NULL,capability TEXT NOT NULL,entity TEXT NOT NULL,
    ticket INTEGER NOT NULL,PRIMARY KEY(owner,project,capability,entity));`,
}

export const snoozeMigration: Migration = {
  id: '018-obligation-actions',
  dependsOn: ['017-personal-obligations'],
  sql: `
  CREATE TABLE obligation_actions (
    owner TEXT NOT NULL, request_id TEXT NOT NULL, obligation TEXT NOT NULL REFERENCES personal_obligations(id),
    seq INTEGER NOT NULL, epoch TEXT NOT NULL, phase TEXT NOT NULL, accepted_at INTEGER NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(owner,request_id), UNIQUE(obligation,seq)
  );`,
}

const parentSQL = `coalesce(json_extract(data,'$.replyTo'), CASE
  WHEN json_extract(data,'$.raw.parent_id') IS NOT NULL AND CAST(json_extract(data,'$.raw.parent_id') AS TEXT) NOT IN ('','0')
  AND json_extract(data,'$.content.blocks[0].type')='quote' THEN json_extract(data,'$.content.blocks[0].ref') END)`

export const replyTablesSql = `CREATE TABLE reply_waits(owner TEXT NOT NULL,request_id TEXT NOT NULL,obligation TEXT NOT NULL,
    binding TEXT NOT NULL,grant_version TEXT NOT NULL,connector TEXT NOT NULL,session_owner TEXT NOT NULL,
    stream TEXT NOT NULL,root TEXT NOT NULL,intermediate TEXT,anchor TEXT NOT NULL,peer TEXT NOT NULL,
    head_position INTEGER NOT NULL,matched TEXT,matched_at INTEGER,PRIMARY KEY(owner,request_id),
    FOREIGN KEY(owner,request_id) REFERENCES obligation_actions(owner,request_id));
  CREATE TABLE reply_wait_checks(owner TEXT NOT NULL,request_id TEXT NOT NULL,seq INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,confirmed INTEGER NOT NULL,event TEXT REFERENCES events(id),
    CHECK((confirmed=1 AND event IS NOT NULL) OR (confirmed=0 AND event IS NULL)),FOREIGN KEY(owner,request_id) REFERENCES reply_waits(owner,request_id));
  CREATE INDEX reply_wait_checks_request ON reply_wait_checks(owner,request_id,at);
  CREATE INDEX reply_wait_parent ON reply_waits(connector,session_owner,stream,anchor,peer);`

export const replyWaitMigration: Migration = {
  id: '019-reply-waits',
  dependsOn: ['018-obligation-actions', '012-message-context'],
  sql: `
  CREATE INDEX event_direct_replies ON events(${parentSQL},occurred_at,id) WHERE kind='message.created';
  ${replyTablesSql}`,
}

export const REPLY_WAIT_OUTCOMES_SQL = `
  CREATE TABLE IF NOT EXISTS reply_wait_outcomes (
    owner TEXT NOT NULL,
    request_id TEXT NOT NULL,
    obligation TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('waiting','verified','answered_unverified')),
    event TEXT,
    reason TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner, request_id)
  );
  CREATE INDEX IF NOT EXISTS reply_wait_outcomes_ob ON reply_wait_outcomes(owner, obligation, updated_at DESC);
`

export function ensureReplyWaitOutcomesSchema(db: DatabaseSync): void {
  db.exec(REPLY_WAIT_OUTCOMES_SQL)
}

export const chatMigration: Migration = {
  id: '020-chat-intake',
  dependsOn: ['012-message-context'],
  sql:
    'CREATE TABLE chat_work(scope TEXT NOT NULL, version TEXT NOT NULL, event TEXT NOT NULL REFERENCES events(id),' +
    ' received INTEGER NOT NULL, occurred TEXT NOT NULL, pos INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(scope,version,event));' +
    'CREATE TABLE chat_scans(scope TEXT NOT NULL,version TEXT NOT NULL,PRIMARY KEY(scope,version));' +
    'CREATE INDEX chat_work_pending ON chat_work(scope,done,version,retry_at,received);' +
    'CREATE TABLE chat_signals(scope TEXT NOT NULL,version TEXT NOT NULL,item TEXT NOT NULL,anchor TEXT NOT NULL REFERENCES events(id),' +
    ' root TEXT NOT NULL REFERENCES events(id),data TEXT NOT NULL,PRIMARY KEY(scope,version,anchor));' +
    'CREATE INDEX chat_signal_item ON chat_signals(scope,version,item);',
}

export const chatActionsMigration: Migration = {
  id: '021-chat-actions',
  dependsOn: ['019-reply-waits', '020-chat-intake'],
  sql: `
  ALTER TABLE reply_wait_checks RENAME TO previous_reply_checks;
  ALTER TABLE reply_waits RENAME TO previous_reply_waits;
  ALTER TABLE obligation_actions RENAME TO previous_actions;
  DROP INDEX reply_wait_checks_request;
  DROP INDEX reply_wait_parent;
  CREATE TABLE obligation_actions(
    owner TEXT NOT NULL, request_id TEXT NOT NULL, obligation TEXT NOT NULL, seq INTEGER NOT NULL,
    epoch TEXT NOT NULL, phase TEXT NOT NULL, accepted_at INTEGER NOT NULL, payload TEXT NOT NULL,
    business_ref TEXT REFERENCES personal_obligations(id), chat_scope TEXT, chat_version TEXT, chat_root TEXT,
    PRIMARY KEY(owner,request_id), UNIQUE(obligation,seq),
    FOREIGN KEY(chat_scope,chat_version,chat_root) REFERENCES chat_signals(scope,version,anchor),
    CHECK((business_ref IS NOT NULL AND business_ref=obligation AND chat_scope IS NULL AND chat_version IS NULL AND chat_root IS NULL)
       OR (business_ref IS NULL AND chat_scope IS NOT NULL AND chat_version IS NOT NULL AND chat_root IS NOT NULL)));
  CREATE TRIGGER validate_chat_action BEFORE INSERT ON obligation_actions WHEN NEW.chat_scope IS NOT NULL AND NOT EXISTS
    (SELECT 1 FROM chat_signals WHERE scope=NEW.chat_scope AND version=NEW.chat_version AND anchor=NEW.chat_root AND root=anchor AND item=NEW.obligation)
    BEGIN SELECT RAISE(ABORT,'Unknown chat obligation'); END;
  ${replyTablesSql}
  INSERT INTO obligation_actions SELECT owner,request_id,obligation,seq,epoch,phase,accepted_at,payload,obligation,NULL,NULL,NULL FROM previous_actions;
  INSERT INTO reply_waits SELECT * FROM previous_reply_waits;
  INSERT INTO reply_wait_checks SELECT * FROM previous_reply_checks;
  DROP TABLE previous_reply_checks;
  DROP TABLE previous_reply_waits;
  DROP TABLE previous_actions;
  `,
}

const candidate = "kind='message.created' AND upper(json_extract(data,'$.raw.msg_type_name'))='MERGE_FORWARD'"
const quote = "json_extract(data,'$.content.blocks[#-1].ref')"

export const chatLinksMigration: Migration = {
  id: '022-chat-links',
  dependsOn: ['021-chat-actions'],
  sql: `
  CREATE INDEX chat_signal_anchor ON chat_signals(scope,anchor);
  CREATE INDEX chat_direct_parent ON events(json_extract(data,'$.replyTo')) WHERE kind='message.created';
  CREATE INDEX chat_forward_original ON events(${quote}) WHERE ${candidate};
  CREATE TABLE chat_linked_signals(scope TEXT NOT NULL,version TEXT NOT NULL,root TEXT NOT NULL,
    other_scope TEXT NOT NULL,other_version TEXT NOT NULL,bridge TEXT NOT NULL REFERENCES events(id),
    event TEXT NOT NULL REFERENCES events(id),data TEXT NOT NULL,
    FOREIGN KEY(scope,version,root) REFERENCES chat_signals(scope,version,anchor),
    PRIMARY KEY(scope,version,root,other_scope,other_version,event));
  CREATE INDEX chat_linked_destination ON chat_linked_signals(other_scope,other_version,event);
  CREATE INDEX chat_linked_bridge ON chat_linked_signals(bridge);
  CREATE INDEX chat_linked_event ON chat_linked_signals(event);
  WITH RECURSIVE descendants(id) AS (
    SELECT id FROM events WHERE ${candidate}
    UNION SELECT e.id FROM events e JOIN descendants p ON json_extract(e.data,'$.replyTo')=p.id WHERE e.kind='message.created')
  UPDATE chat_work SET done=0,retry_at=0 WHERE done=1 AND event IN descendants;
`,
}

export const briefingMigration: Migration = {
  id: '023-private-briefings',
  dependsOn: ['009-watch'],
  sql: `
  CREATE TABLE briefing_cursors(owner TEXT PRIMARY KEY,cut INTEGER NOT NULL,initialized INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE briefing_baselines(owner TEXT NOT NULL,id TEXT NOT NULL,state TEXT NOT NULL,priority TEXT NOT NULL,PRIMARY KEY(owner,id));
  CREATE TABLE briefing_runs(owner TEXT NOT NULL,slot INTEGER NOT NULL,since INTEGER NOT NULL,cut INTEGER NOT NULL,zone TEXT NOT NULL,items TEXT NOT NULL,
    PRIMARY KEY(owner,slot));
  CREATE TABLE briefing_watches(owner TEXT NOT NULL,occurrence TEXT NOT NULL,PRIMARY KEY(owner,occurrence));`,
}

export const UNIFIED_BRIEFINGS_SQL = `
  CREATE TABLE IF NOT EXISTS unified_briefings (
    briefing_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    trigger_kind TEXT NOT NULL,
    slot TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    content_hash TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    generated_at_ms INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_unified_briefings_owner_time
    ON unified_briefings(owner, generated_at_ms DESC, sequence DESC);
`

export function ensureUnifiedBriefingsSchema(db: DatabaseSync): void {
  db.exec(UNIFIED_BRIEFINGS_SQL)
}

export const ignoreRuleMigration: Migration = {
  id: '024-ignore-rules',
  dependsOn: ['017-personal-obligations'],
  sql: `
CREATE TABLE ignore_rules (
  owner TEXT NOT NULL,
  id TEXT NOT NULL,
  project TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'deleted')),
  predicate TEXT NOT NULL,
  description TEXT NOT NULL,
  origin TEXT NOT NULL,
  activated_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner, id)
);

CREATE TABLE ignore_rule_baseline (
  owner TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  item TEXT NOT NULL,
  PRIMARY KEY (owner, rule_id, item),
  FOREIGN KEY (owner, rule_id) REFERENCES ignore_rules (owner, id)
);

CREATE TABLE ignore_rule_effects (
  owner TEXT NOT NULL,
  item TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  rule_version INTEGER NOT NULL CHECK (rule_version >= 1),
  reason TEXT NOT NULL CHECK (reason IN ('confirmed', 'new_item')),
  at INTEGER NOT NULL,
  item_version TEXT NOT NULL,
  PRIMARY KEY (owner, item),
  FOREIGN KEY (owner, rule_id) REFERENCES ignore_rules (owner, id)
);

CREATE TABLE ignore_rule_requests (
  owner TEXT NOT NULL,
  request_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('activate', 'disable', 'remove')),
  payload_digest TEXT NOT NULL,
  result TEXT NOT NULL,
  PRIMARY KEY (owner, request_id)
);

CREATE INDEX idx_ignore_rules_owner_project_status
  ON ignore_rules (owner, project, status, activated_at, id);

CREATE INDEX idx_ignore_rules_owner_updated
  ON ignore_rules (owner, updated_at);

CREATE INDEX idx_ignore_rules_owner_status_activated
  ON ignore_rules (owner, status, activated_at, id);

CREATE INDEX idx_ignore_rule_effects_owner_rule
  ON ignore_rule_effects (owner, rule_id, at, item);
`.trim(),
}

export const PRIVATE_SOURCE_ARCHIVE_SQL = 'CREATE TABLE IF NOT EXISTS private_source_archive (reserved INTEGER);'

export function ensurePrivateSourceArchiveSchema(db: DatabaseSync): void {
  db.exec(PRIVATE_SOURCE_ARCHIVE_SQL)
}

export const SYNC_CURSORS_V2_SQL = `
  CREATE TABLE IF NOT EXISTS sync_cursors_v2 (
    connector_id TEXT NOT NULL,
    stream_key TEXT NOT NULL,
    cursor_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (connector_id, stream_key)
  ) STRICT;
`

export function ensureSyncCursorsV2Schema(db: DatabaseSync): void {
  db.exec(SYNC_CURSORS_V2_SQL)
}
