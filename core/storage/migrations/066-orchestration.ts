// Adapted from Orca src/main/runtime/orchestration/db/orchestration-records.ts (d337d7a2).
// MIT, Copyright (c) 2026 Lovecast Inc.
// SupaMec keeps task dependencies and message delivery in the harness. Dispatches record
// individual attempts, and gates reference approvals without copying their decisions.
import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'

export const ORCHESTRATION_MESSAGE_KINDS = [
  'status', 'dispatch', 'worker_done', 'merge_ready', 'escalation',
  'handoff', 'decision_gate', 'question', 'heartbeat',
] as const

const kinds = ORCHESTRATION_MESSAGE_KINDS.map(kind => `'${kind}'`).join(', ')

export const decisionGatesSql = `
  CREATE VIEW IF NOT EXISTS harness_decision_gates AS
  SELECT a.* FROM harness_approvals a
  JOIN runs r ON r.run_id = a.run_id AND r.owner = a.owner
  JOIN sessions s ON s.session_id = a.session_id AND s.run_id = a.run_id;
`

export function ensureOrchestrationSchema(db: DatabaseSync): void {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('board_messages') WHERE name = 'orchestration_kind'").get()) {
    db.exec(`ALTER TABLE board_messages ADD COLUMN orchestration_kind TEXT
      CHECK (orchestration_kind IN (${kinds}))`)
  }

  db.exec(`
    ${decisionGatesSql}

    CREATE VIEW IF NOT EXISTS harness_orchestration_messages AS
    SELECT m.*, coalesce(m.orchestration_kind, CASE
      WHEN m.topic IN (${kinds}) THEN m.topic
      WHEN m.topic = 'result' THEN 'worker_done'
      WHEN m.topic = 'verification_rejected' THEN 'escalation'
      ELSE 'status' END) AS kind
    FROM board_messages m;

    CREATE TABLE IF NOT EXISTS harness_dispatches (
      dispatch_id INTEGER PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES shared_tasks(task_id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      dispatched_at INTEGER,
      settled_at INTEGER,
      outcome TEXT CHECK (outcome IN ('completed', 'failed', 'cancelled')),
      CHECK ((settled_at IS NULL) = (outcome IS NULL))
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS harness_one_active_dispatch
      ON harness_dispatches(task_id) WHERE settled_at IS NULL;
    CREATE INDEX IF NOT EXISTS harness_dispatches_session
      ON harness_dispatches(session_id, settled_at);

    CREATE TABLE IF NOT EXISTS harness_dispatch_gates (
      approval_id TEXT NOT NULL REFERENCES harness_approvals(approval_id) ON DELETE CASCADE,
      dispatch_id INTEGER NOT NULL REFERENCES harness_dispatches(dispatch_id) ON DELETE CASCADE,
      PRIMARY KEY (approval_id, dispatch_id)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS harness_gates_dispatch ON harness_dispatch_gates(dispatch_id);

    CREATE TRIGGER IF NOT EXISTS harness_task_dispatch
    AFTER UPDATE OF status, claimed_by_session_id ON shared_tasks
    WHEN OLD.status <> NEW.status OR OLD.claimed_by_session_id IS NOT NEW.claimed_by_session_id
    BEGIN
      UPDATE harness_dispatches
      SET settled_at = NEW.updated_at,
          outcome = CASE NEW.status WHEN 'done' THEN 'completed' WHEN 'blocked' THEN 'failed' ELSE 'cancelled' END
      WHERE task_id = NEW.task_id AND settled_at IS NULL
        AND (NEW.status NOT IN ('claimed', 'ready_for_verification') OR session_id IS NOT NEW.claimed_by_session_id);

      UPDATE harness_dispatches SET dispatched_at = NEW.updated_at
      WHERE task_id = NEW.task_id AND settled_at IS NULL AND dispatched_at IS NULL
        AND session_id = NEW.claimed_by_session_id AND NEW.status = 'claimed';

      INSERT INTO harness_dispatches (task_id, session_id, created_at, dispatched_at)
      SELECT NEW.task_id, NEW.claimed_by_session_id, NEW.updated_at, NEW.updated_at
      WHERE NEW.status = 'claimed' AND NEW.claimed_by_session_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM harness_dispatches WHERE task_id = NEW.task_id AND settled_at IS NULL);
    END;

    CREATE TRIGGER IF NOT EXISTS harness_dispatch_gate
    AFTER INSERT ON harness_approvals
    BEGIN
      INSERT INTO harness_dispatch_gates (approval_id, dispatch_id)
      SELECT NEW.approval_id, d.dispatch_id FROM harness_dispatches d
      JOIN shared_tasks t ON t.task_id = d.task_id AND t.run_id = NEW.run_id
      WHERE d.session_id = NEW.session_id AND d.settled_at IS NULL AND NEW.status = 'pending' AND t.status = 'claimed';
    END;

    CREATE TRIGGER IF NOT EXISTS harness_dispatch_stop
    AFTER UPDATE OF state ON sessions WHEN NEW.state = 'stopped' AND OLD.state <> 'stopped'
    BEGIN
      UPDATE shared_tasks SET status = 'blocked', updated_at = NEW.updated_at, version = version + 1
      WHERE run_id = NEW.run_id AND claimed_by_session_id = NEW.session_id
        AND status IN ('claimed', 'ready_for_verification');
      UPDATE harness_approvals SET status = 'cancelled', decision_reason = 'session_stopped', decided_at = NEW.updated_at
      WHERE run_id = NEW.run_id AND session_id = NEW.session_id AND status = 'pending';
      UPDATE harness_dispatches SET settled_at = NEW.updated_at, outcome = 'cancelled'
      WHERE session_id = NEW.session_id AND dispatched_at IS NULL AND settled_at IS NULL;
    END;
  `)
}

function migrateOrchestration(db: DatabaseSync): void {
  ensureOrchestrationSchema(db)
  db.exec(`
    INSERT INTO harness_dispatches (task_id, session_id, created_at, dispatched_at)
    SELECT t.task_id, s.session_id, t.updated_at, t.updated_at
    FROM shared_tasks t JOIN sessions s ON s.session_id = t.claimed_by_session_id AND s.run_id = t.run_id
    WHERE t.status IN ('claimed', 'ready_for_verification') AND s.state <> 'stopped'
      AND NOT EXISTS (SELECT 1 FROM harness_dispatches WHERE task_id = t.task_id);

    INSERT INTO harness_dispatches (task_id, session_id, created_at)
    SELECT t.task_id, s.session_id, s.created_at
    FROM shared_tasks t JOIN sessions s ON s.run_id = t.run_id
    WHERE t.status = 'open' AND s.state = 'waiting'
      AND s.summary = '[deferred_task:' || t.task_id || '] Assigned task: ' || t.title
      AND NOT EXISTS (SELECT 1 FROM harness_dispatches WHERE task_id = t.task_id)
    GROUP BY t.task_id HAVING count(*) = 1;

    INSERT OR IGNORE INTO harness_dispatch_gates (approval_id, dispatch_id)
    SELECT a.approval_id, d.dispatch_id FROM harness_decision_gates a
    JOIN harness_dispatches d ON d.session_id = a.session_id AND d.settled_at IS NULL
    JOIN shared_tasks t ON t.task_id = d.task_id AND t.run_id = a.run_id
    WHERE a.status = 'pending' AND t.status = 'claimed';
  `)
}

export const orchestrationMigration: Migration = {
  id: '066-orchestration',
  dependsOn: ['065-remote-devices'],
  sql: '',
  run: migrateOrchestration,
}
