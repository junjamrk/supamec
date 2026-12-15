import type { Migration } from './runner.ts'

export const specRevisionSql = `
  CREATE TABLE IF NOT EXISTS agent_spec_revisions (
    owner TEXT NOT NULL, spec_id TEXT NOT NULL, revision INTEGER NOT NULL,
    snapshot TEXT NOT NULL, PRIMARY KEY(owner, spec_id, revision)
  );
  CREATE TABLE IF NOT EXISTS session_spec_pins (
    session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
    owner TEXT NOT NULL, spec_id TEXT NOT NULL, revision INTEGER NOT NULL,
    FOREIGN KEY(owner, spec_id, revision) REFERENCES agent_spec_revisions(owner, spec_id, revision)
  );
  CREATE TABLE IF NOT EXISTS recovered_session_spec_pins (
    session_id TEXT PRIMARY KEY REFERENCES session_spec_pins(session_id) ON DELETE CASCADE
  );
`

export const attentionBudgetSql = `
  CREATE TABLE IF NOT EXISTS attention_deferred_proposals (
    owner TEXT NOT NULL, proposal_id TEXT NOT NULL, PRIMARY KEY(owner, proposal_id)
  );
  CREATE TABLE IF NOT EXISTS attention_triage_budget (
    owner TEXT NOT NULL, day TEXT NOT NULL, used INTEGER NOT NULL, burst REAL NOT NULL, PRIMARY KEY(owner, day)
  );
`

export const delegatedResearchSql = `
  CREATE TABLE IF NOT EXISTS deferred_research_attempts (
    owner TEXT NOT NULL, conversation TEXT NOT NULL, source TEXT NOT NULL, state TEXT NOT NULL,
    budget_tokens INTEGER NOT NULL, timeout_ms INTEGER NOT NULL, PRIMARY KEY(owner, conversation, source)
  );
`

export const packScheduleSql = `
  CREATE TABLE IF NOT EXISTS pack_routine_owners (
    owner TEXT NOT NULL, pack TEXT NOT NULL, id TEXT NOT NULL UNIQUE, resume_state TEXT, PRIMARY KEY(owner, pack, id)
  );
  CREATE TABLE IF NOT EXISTS pack_preset_owners (
    owner TEXT NOT NULL, pack TEXT NOT NULL, id TEXT NOT NULL UNIQUE, revision INTEGER NOT NULL, PRIMARY KEY(owner, pack, id)
  );
`

export const packChoicesSql = `
  CREATE TABLE IF NOT EXISTS scenario_pack_choices (
    owner TEXT NOT NULL, pack TEXT NOT NULL, enabled INTEGER NOT NULL, PRIMARY KEY(owner, pack)
  );
`

export const delegationLifecycleMigration: Migration = {
  id: '049-delegation-lifecycle',
  dependsOn: ['048-outbound-proof'],
  sql: [specRevisionSql, attentionBudgetSql, delegatedResearchSql, packScheduleSql, packChoicesSql].join('\n'),
}
