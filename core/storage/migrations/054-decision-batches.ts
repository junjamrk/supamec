import type { Migration } from './runner.ts'

export const decisionBatchesMigration: Migration = {
  id: '054-decision-batches',
  dependsOn: ['053-observation-runtime'],
  sql: `
    CREATE TABLE IF NOT EXISTS decision_batches (
      owner TEXT NOT NULL, scope_key TEXT NOT NULL, batch_id TEXT NOT NULL,
      revision INTEGER NOT NULL, state_json TEXT NOT NULL CHECK(json_valid(state_json)),
      opened_at INTEGER NOT NULL, closed_at INTEGER,
      PRIMARY KEY(owner, scope_key, batch_id), UNIQUE(owner, scope_key, revision)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS one_open_decision_batch
      ON decision_batches(owner, scope_key) WHERE closed_at IS NULL;
    CREATE TABLE IF NOT EXISTS decision_tasks (
      owner TEXT NOT NULL, scope_key TEXT NOT NULL, batch_id TEXT NOT NULL, task_id TEXT NOT NULL,
      input_json TEXT NOT NULL CHECK(json_valid(input_json)), decision TEXT NOT NULL, rule_id TEXT,
      outcome_json TEXT CHECK(json_valid(outcome_json)), settled_at INTEGER,
      PRIMARY KEY(owner, scope_key, task_id),
      FOREIGN KEY(owner, scope_key, batch_id) REFERENCES decision_batches(owner, scope_key, batch_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS decision_tasks_by_batch ON decision_tasks(owner, scope_key, batch_id);
    CREATE UNIQUE INDEX IF NOT EXISTS independent_decision_results
      ON decision_tasks(owner, scope_key, json_extract(outcome_json,'$.evidence.reference'),
        json_extract(outcome_json,'$.evidence.version')) WHERE outcome_json IS NOT NULL;
  `,
}
