import type { Migration } from './runner.ts'

/**
 * Tool-call approvals for harness sessions (internal loop and ACP agents).
 * A pending row is a question to the owner; an approved, unconsumed row is a one-shot grant.
 */
export const harnessApprovalsSql = `
  CREATE TABLE IF NOT EXISTS harness_approvals (
    approval_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    owner TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    title TEXT,
    args_json TEXT NOT NULL CHECK(json_valid(args_json)),
    reason TEXT NOT NULL,
    source TEXT NOT NULL CHECK(source IN ('loop', 'acp')),
    native_session_id TEXT,
    tool_call_id TEXT,
    status TEXT NOT NULL CHECK(status IN ('pending', 'approved', 'rejected', 'cancelled')),
    decision_reason TEXT,
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    consumed_at INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS harness_approvals_pending
    ON harness_approvals(run_id, created_at) WHERE status = 'pending';
  CREATE INDEX IF NOT EXISTS harness_approvals_grants
    ON harness_approvals(session_id, tool_name) WHERE status = 'approved' AND consumed_at IS NULL;
`

export const acpApprovalsMigration: Migration = {
  id: '055-acp-approvals',
  dependsOn: ['054-decision-batches'],
  sql: harnessApprovalsSql,
}
