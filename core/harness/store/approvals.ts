import type { DatabaseSync } from 'node:sqlite'
import { harnessApprovalsSql } from '../../storage/migrations/055-acp-approvals.ts'
import { decisionGatesSql } from '../../storage/migrations/066-orchestration.ts'

// These approvals are issued by the ACP bridge for one live MCP request only.
export function isMcpApproval(id: string): boolean {
  return id.startsWith('appr_mcp_')
}

export type HarnessApprovalStatus = 'pending' | 'approved' | 'rejected' | 'cancelled'
export type HarnessApprovalSource = 'loop' | 'acp'

export interface HarnessApproval {
  approvalId: string
  runId: string
  sessionId: string
  owner: string
  /** Policy tool name the gate evaluated (`acp.execute`, `write_file`, ...). */
  toolName: string
  /** What the agent said it is about to do, for display. */
  title?: string
  args: Record<string, unknown>
  reason: string
  source: HarnessApprovalSource
  /** ACP session that asked; with `toolCallId` it pins the exact request. */
  nativeSessionId?: string
  toolCallId?: string
  status: HarnessApprovalStatus
  decisionReason?: string
  createdAt: number
  decidedAt?: number
}

export type CreateHarnessApprovalInput = Omit<HarnessApproval, 'status' | 'decisionReason' | 'decidedAt'>

const COLUMNS = `approval_id, run_id, session_id, owner, tool_name, title, args_json, reason, source,
  native_session_id, tool_call_id, status, decision_reason, created_at, decided_at`

export function rowToApproval(row: Record<string, unknown>): HarnessApproval {
  const optional = (key: string): string | undefined => (row[key] == null ? undefined : String(row[key]))
  const title = optional('title')
  const nativeSessionId = optional('native_session_id')
  const toolCallId = optional('tool_call_id')
  const decisionReason = optional('decision_reason')
  return {
    approvalId: String(row.approval_id),
    runId: String(row.run_id),
    sessionId: String(row.session_id),
    owner: String(row.owner),
    toolName: String(row.tool_name),
    ...(title ? { title } : {}),
    args: JSON.parse(String(row.args_json)) as Record<string, unknown>,
    reason: String(row.reason),
    source: String(row.source) as HarnessApprovalSource,
    ...(nativeSessionId ? { nativeSessionId } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    status: String(row.status) as HarnessApprovalStatus,
    ...(decisionReason ? { decisionReason } : {}),
    createdAt: Number(row.created_at),
    ...(row.decided_at == null ? {} : { decidedAt: Number(row.decided_at) }),
  }
}

/** Durable tool-call approvals: pending questions survive restarts; approved rows are one-shot grants. */
export class HarnessApprovalStore {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(harnessApprovalsSql)
    db.exec(decisionGatesSql)
  }

  create(input: CreateHarnessApprovalInput): HarnessApproval {
    const result = this.db.prepare(`INSERT INTO harness_approvals (${COLUMNS})
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL
      FROM sessions s JOIN runs r ON r.run_id = s.run_id
      WHERE s.session_id = ? AND s.run_id = ? AND r.owner = ? AND s.state <> 'stopped' AND r.state <> 'stopped'`).run(
      input.approvalId, input.runId, input.sessionId, input.owner, input.toolName, input.title ?? null,
      JSON.stringify(input.args), input.reason, input.source, input.nativeSessionId ?? null, input.toolCallId ?? null,
      input.createdAt, input.sessionId, input.runId, input.owner,
    )
    if (!result.changes) throw new Error('Approval session does not belong to this run and owner')
    return this.get(input.approvalId)!
  }

  get(approvalId: string): HarnessApproval | null {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM harness_decision_gates WHERE approval_id = ?`).get(approvalId)
    return row ? rowToApproval(row) : null
  }

  listPending(filter: { runId?: string; sessionId?: string } = {}): HarnessApproval[] {
    const rows = this.db.prepare(`SELECT ${COLUMNS} FROM harness_decision_gates WHERE status = 'pending'
      AND (? IS NULL OR run_id = ?) AND (? IS NULL OR session_id = ?) ORDER BY created_at ASC, approval_id ASC`)
      .all(filter.runId ?? null, filter.runId ?? null, filter.sessionId ?? null, filter.sessionId ?? null)
    return rows.map(rowToApproval)
  }

  /** Settles a pending approval once; returns null when it was already settled. */
  decide(approvalId: string, status: Exclude<HarnessApprovalStatus, 'pending'>, at: number, reason?: string): HarnessApproval | null {
    const consumed = status === 'approved' && isMcpApproval(approvalId) ? at : null
    const res = this.db.prepare(`UPDATE harness_approvals SET status = ?, decision_reason = ?, decided_at = ?,
      consumed_at = COALESCE(?, consumed_at)
      WHERE approval_id = (SELECT approval_id FROM harness_decision_gates WHERE approval_id = ? AND status = 'pending')`).run(status, reason ?? null, at, consumed, approvalId)
    return Number(res.changes) > 0 ? this.get(approvalId) : null
  }

  /** An approval answered directly to a live agent request is spent at once. */
  markConsumed(approvalId: string, at: number): void {
    this.db.prepare(`UPDATE harness_approvals SET consumed_at = ? WHERE approval_id = (
      SELECT approval_id FROM harness_decision_gates WHERE approval_id = ? AND consumed_at IS NULL
    )`).run(at, approvalId)
  }

  /** Spends the oldest unconsumed grant for this session and tool. */
  consumeGrant(sessionId: string, toolName: string, at: number): boolean {
    const res = this.db.prepare(`UPDATE harness_approvals SET consumed_at = ? WHERE approval_id = (
      SELECT approval_id FROM harness_decision_gates WHERE session_id = ? AND tool_name = ? AND status = 'approved' AND consumed_at IS NULL
      ORDER BY decided_at ASC, approval_id ASC LIMIT 1)`).run(at, sessionId, toolName)
    return Number(res.changes) > 0
  }

  listForRun(runId: string): HarnessApproval[] {
    return this.db.prepare(`SELECT ${COLUMNS} FROM harness_decision_gates WHERE run_id = ? ORDER BY created_at ASC, approval_id ASC`)
      .all(runId).map(rowToApproval)
  }
}
