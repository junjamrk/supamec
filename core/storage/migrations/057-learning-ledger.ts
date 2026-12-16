import type { Migration } from './runner.ts'

// Learning consumes verified outcomes only. Tasks keep their recorded input so a
// candidate can be replayed with and without it. Artifacts are immutable bodies;
// generations are the only way an artifact becomes active or retired.
export const learningLedgerMigration: Migration = {
  id: '057-learning-ledger',
  dependsOn: ['054-decision-batches'],
  sql: `
    CREATE TABLE IF NOT EXISTS learning_tasks (
      owner TEXT NOT NULL, task_id TEXT NOT NULL, task_kind TEXT NOT NULL, audience TEXT NOT NULL,
      input_json TEXT NOT NULL CHECK(json_valid(input_json)), arm TEXT,
      verdict TEXT NOT NULL DEFAULT 'unverified' CHECK(verdict IN ('verified','failed','tentative','unverified')),
      recorded_at INTEGER NOT NULL, judged_at INTEGER,
      PRIMARY KEY(owner, task_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS learning_tasks_by_kind ON learning_tasks(owner, task_kind, recorded_at);
    CREATE TABLE IF NOT EXISTS learning_evidence (
      owner TEXT NOT NULL, evidence_id TEXT NOT NULL, task_id TEXT NOT NULL, kind TEXT NOT NULL,
      tier TEXT NOT NULL CHECK(tier IN ('machine','behavior','unverified')), source TEXT NOT NULL,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), observed_at INTEGER NOT NULL,
      PRIMARY KEY(owner, evidence_id),
      FOREIGN KEY(owner, task_id) REFERENCES learning_tasks(owner, task_id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS learning_evidence_by_task ON learning_evidence(owner, task_id);
    CREATE TABLE IF NOT EXISTS learning_artifacts (
      owner TEXT NOT NULL, artifact_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('playbook_bullet','skill','rule','preference','tool_binding')),
      topic TEXT NOT NULL, audience TEXT NOT NULL,
      body_json TEXT NOT NULL CHECK(json_valid(body_json)),
      source_tasks_json TEXT NOT NULL CHECK(json_valid(source_tasks_json)),
      status TEXT NOT NULL CHECK(status IN ('candidate','active','retired','rejected')),
      gate_json TEXT CHECK(gate_json IS NULL OR json_valid(gate_json)),
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(owner, artifact_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS learning_artifacts_by_status ON learning_artifacts(owner, status, kind, topic);
    CREATE TABLE IF NOT EXISTS learning_exposures (
      owner TEXT NOT NULL, task_id TEXT NOT NULL, artifact_id TEXT NOT NULL,
      PRIMARY KEY(owner, task_id, artifact_id),
      FOREIGN KEY(owner, task_id) REFERENCES learning_tasks(owner, task_id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS learning_exposures_by_artifact ON learning_exposures(owner, artifact_id);
    CREATE TABLE IF NOT EXISTS learning_generations (
      owner TEXT NOT NULL, seq INTEGER NOT NULL, generation_id TEXT NOT NULL, parent_seq INTEGER,
      action TEXT NOT NULL CHECK(action IN ('publish','rollback')), reason TEXT NOT NULL,
      added_json TEXT NOT NULL CHECK(json_valid(added_json)),
      removed_json TEXT NOT NULL CHECK(json_valid(removed_json)),
      evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
      reverts_seq INTEGER, reverted_by_seq INTEGER, entry_count INTEGER NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(owner, seq), UNIQUE(owner, generation_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS learning_generations_by_time ON learning_generations(owner, created_at);
  `,
}
