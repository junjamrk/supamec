// Adapted from Orca src/main/runtime/orchestration/db/orchestration-records.ts (d337d7a2).
// MIT, Copyright (c) 2026 Lovecast Inc.
// SupaMec scopes attempts to run sessions and projects gates from live tool approvals.
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { harnessApprovalResolveRequest } from '../../api/schemas.ts'
import { orchestrationMessageKindSchema, type OrchestrationMessage, type OrchestrationMessageKind } from '../schema.ts'
import { ensureBrainMemoryControlsSchema } from '../../storage/migrations/100-brain-memory-controls.ts'
import { rowToApproval } from './approvals.ts'
import { mapBoardMessage } from './board-and-wakeups.ts'

type RunScope = { owner: string; runId: string }
type TaskScope = RunScope & { taskId?: string; sessionId?: string }

const dispatchSchema = z.object({
  dispatchId: z.number().int().positive(),
  runId: z.string(),
  taskId: z.string(),
  sessionId: z.string(),
  status: z.enum(['pending', 'dispatched', 'blocked', 'completed', 'failed', 'cancelled']),
  createdAt: z.number().int(),
  dispatchedAt: z.number().int().nullable(),
  settledAt: z.number().int().nullable(),
})
export type TaskDispatch = z.infer<typeof dispatchSchema>

const gateBindings = z.array(dispatchSchema.pick({ dispatchId: true, taskId: true }))

export class OrchestrationStore {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  reserveDispatch(input: RunScope & { taskId: string; sessionId: string; nowMs: number }): void {
    const result = this.db.prepare(`
      INSERT INTO harness_dispatches (task_id, session_id, created_at)
      SELECT t.task_id, s.session_id, ? FROM shared_tasks t
      JOIN sessions s ON s.run_id = t.run_id JOIN runs r ON r.run_id = t.run_id
      WHERE t.task_id = ? AND s.session_id = ? AND t.run_id = ? AND r.owner = ?
        AND t.status = 'open' AND s.state = 'waiting' AND r.state <> 'stopped'
    `).run(input.nowMs, input.taskId, input.sessionId, input.runId, input.owner)
    if (!result.changes) throw new Error('Cannot reserve this task for the session')
  }

  markDispatched(runId: string, taskId: string, sessionId: string, nowMs: number): void {
    try {
      this.db.prepare(`
        UPDATE harness_dispatches
        SET dispatched_at = COALESCE(dispatched_at, ?)
        WHERE task_id = ? AND session_id = ? AND settled_at IS NULL
          AND EXISTS (SELECT 1 FROM shared_tasks t WHERE t.task_id = ? AND t.run_id = ?)
      `).run(nowMs, taskId, sessionId, taskId, runId)
    } catch {
      // harness_dispatches optional in minimal unit mocks
    }
  }

  markSettled(
    runId: string,
    taskId: string,
    sessionId: string,
    outcome: 'completed' | 'failed' | 'cancelled',
    nowMs: number,
  ): void {
    try {
      this.db.prepare(`
        UPDATE harness_dispatches
        SET dispatched_at = COALESCE(dispatched_at, ?),
            settled_at = COALESCE(settled_at, ?),
            outcome = COALESCE(outcome, ?)
        WHERE task_id = ? AND session_id = ? AND settled_at IS NULL
          AND EXISTS (SELECT 1 FROM shared_tasks t WHERE t.task_id = ? AND t.run_id = ?)
      `).run(nowMs, nowMs, outcome, taskId, sessionId, taskId, runId)
    } catch {
      // harness_dispatches optional in minimal unit mocks
    }
  }

  /** A launch is queued or waiting for an earlier task, so the session has no transcript yet but is not dead. */
  hasPendingLaunch(sessionId: string): boolean {
    ensureBrainMemoryControlsSchema(this.db)
    return Boolean(this.db.prepare('SELECT 1 FROM harness_pending_launches WHERE session_id = ?').get(sessionId))
  }

  listDispatches(input: TaskScope & { activeOnly?: boolean }): TaskDispatch[] {
    const rows = this.db.prepare(`
      SELECT d.dispatch_id AS dispatchId, t.run_id AS runId, d.task_id AS taskId, d.session_id AS sessionId,
        d.created_at AS createdAt, d.dispatched_at AS dispatchedAt, d.settled_at AS settledAt,
        CASE WHEN d.outcome IS NOT NULL THEN d.outcome
             WHEN d.dispatched_at IS NULL THEN 'pending'
             WHEN s.state = 'blocked' OR EXISTS (
               SELECT 1 FROM harness_dispatch_gates g JOIN harness_decision_gates a USING (approval_id)
               WHERE g.dispatch_id = d.dispatch_id AND a.status = 'pending'
             ) THEN 'blocked'
             ELSE 'dispatched' END AS status
      FROM harness_dispatches d JOIN shared_tasks t ON t.task_id = d.task_id
      JOIN sessions s ON s.session_id = d.session_id AND s.run_id = t.run_id
      JOIN runs r ON r.run_id = t.run_id
      WHERE r.run_id = ? AND r.owner = ? AND (? IS NULL OR d.task_id = ?)
        AND (? IS NULL OR d.session_id = ?) AND (? = 0 OR d.settled_at IS NULL)
      ORDER BY d.dispatch_id
    `).all(input.runId, input.owner, input.taskId ?? null, input.taskId ?? null,
      input.sessionId ?? null, input.sessionId ?? null, input.activeOnly ? 1 : 0)
    return rows.map(row => dispatchSchema.parse(row))
  }

  listDecisionGates(input: TaskScope & { pendingOnly?: boolean }) {
    const rows = this.db.prepare(`
      SELECT a.*, json_group_array(json_object('dispatchId', d.dispatch_id, 'taskId', d.task_id))
        FILTER (WHERE d.dispatch_id IS NOT NULL) AS bindings
      FROM harness_decision_gates a
      LEFT JOIN harness_dispatch_gates g ON g.approval_id = a.approval_id
      LEFT JOIN harness_dispatches d ON d.dispatch_id = g.dispatch_id
      WHERE a.run_id = ? AND a.owner = ? AND (? IS NULL OR d.task_id = ?)
        AND (? IS NULL OR a.session_id = ?) AND (? = 0 OR a.status = 'pending')
      GROUP BY a.approval_id ORDER BY a.created_at, a.approval_id
    `).all(input.runId, input.owner, input.taskId ?? null, input.taskId ?? null,
      input.sessionId ?? null, input.sessionId ?? null, input.pendingOnly ? 1 : 0)
    return rows.map(row => {
      const approval = rowToApproval(row)
      return {
        approvalId: approval.approvalId,
        runId: approval.runId,
        sessionId: approval.sessionId,
        bindings: gateBindings.parse(JSON.parse(String(row.bindings))),
        source: approval.source,
        toolName: approval.toolName,
        question: approval.title ?? `${approval.toolName}: ${approval.reason}`,
        options: [...harnessApprovalResolveRequest.shape.decision.options],
        status: approval.status,
        decisionReason: approval.decisionReason,
        createdAt: approval.createdAt,
        decidedAt: approval.decidedAt,
      }
    })
  }

  listMessages(input: RunScope & { kind?: OrchestrationMessageKind; limit?: number }): OrchestrationMessage[] {
    const rows = this.db.prepare(`
      SELECT m.* FROM harness_orchestration_messages m JOIN runs r ON r.run_id = m.run_id
      JOIN sessions s ON s.session_id = m.from_session_id AND s.run_id = m.run_id
      WHERE r.run_id = ? AND r.owner = ? AND (? IS NULL OR m.kind = ?)
      ORDER BY m.created_at, m.msg_id LIMIT ?
    `).all(input.runId, input.owner, input.kind ?? null, input.kind ?? null,
      Math.max(1, Math.min(500, Math.floor(input.limit ?? 100))))
    return rows.map(row => ({ ...mapBoardMessage(row), kind: orchestrationMessageKindSchema.parse(row.kind) }))
  }
}

export type DecisionGate = ReturnType<OrchestrationStore['listDecisionGates']>[number]
