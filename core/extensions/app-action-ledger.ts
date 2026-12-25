import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { SentWrite } from './app-outbound-writes.ts'

export type AppActionLedgerOutcome =
  | 'executed'
  | 'scheduled_auto_undo'
  | 'pending_owner_approval'
  | 'executing'
  | 'denied'
  /** It may have taken effect. Counts as spent, and is not repeated, until the owner says what happened. */
  | 'unknown'

export interface AppActionLedgerEntry {
  readonly actionLogId: string
  readonly owner: string
  readonly appId: string
  readonly actionId: string
  readonly caller: 'app_ui' | 'chief' | 'app_worker'
  readonly outcome: AppActionLedgerOutcome
  readonly simulatedPaper: boolean
  readonly involvesMoney: boolean
  readonly currency: string | null
  readonly amount: number | null
  readonly day: string
  readonly outboundIntentId: string | null
  readonly undoDeadlineMs: number | null
  readonly installationId: string | null
  readonly snapshotSha256: string | null
  readonly args: Record<string, unknown>
  readonly result: unknown
  readonly createdAt: number
}

/** The request Core sent for an execution, as recorded just before it went out. */
export function readSentWrite(result: unknown): SentWrite | null {
  const sent = result && typeof result === 'object' ? (result as { _sentWrite?: unknown })._sentWrite : null
  return sent && typeof sent === 'object' ? sent as SentWrite : null
}

/** What apps did, what it cost, and what is still open (H8). */
export class AppActionLedger {
  protected readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  recordAction(input: {
    actionLogId?: string
    owner: string
    appId: string
    actionId: string
    caller: 'app_ui' | 'chief' | 'app_worker'
    outcome: AppActionLedgerOutcome
    simulatedPaper: boolean
    involvesMoney: boolean
    currency?: string | null
    amount?: number | null
    day: string
    outboundIntentId?: string | null
    undoDeadlineMs?: number | null
    installationId?: string | null
    snapshotSha256?: string | null
    args: Record<string, unknown>
    result?: unknown
    nowMs?: number
  }): AppActionLedgerEntry {
    const actionLogId = input.actionLogId ?? randomUUID()
    const createdAt = Math.trunc(input.nowMs ?? Date.now())
    const argsJson = JSON.stringify(input.args)
    const resultJson = input.result === undefined ? null : JSON.stringify(input.result)
    const undoDeadlineMs = input.undoDeadlineMs == null ? null : Math.trunc(input.undoDeadlineMs)
    this.db
      .prepare(`
        INSERT INTO app_action_ledger (
          action_log_id, owner, app_id, action_id, caller, outcome,
          simulated_paper, involves_money, currency, amount, day,
          outbound_intent_id, undo_deadline_ms, installation_id, snapshot_sha256,
          args_json, result_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        actionLogId,
        input.owner,
        input.appId,
        input.actionId,
        input.caller,
        input.outcome,
        input.simulatedPaper ? 1 : 0,
        input.involvesMoney ? 1 : 0,
        input.currency ?? null,
        input.amount ?? null,
        input.day,
        input.outboundIntentId ?? null,
        undoDeadlineMs,
        input.installationId ?? null,
        input.snapshotSha256 ?? null,
        argsJson,
        resultJson,
        createdAt,
      )
    return this.getAction(input.owner, actionLogId)!
  }

  /** Atomically claims an action transition (e.g. `scheduled_auto_undo -> executing` or `pending_owner_approval -> executing`). */
  claimActionOutcome(
    owner: string,
    appId: string,
    actionLogId: string,
    expectedOutcome: AppActionLedgerOutcome,
    nextOutcome: AppActionLedgerOutcome,
    opts: { day?: string; result?: unknown } = {},
  ): boolean {
    const resultJson = opts.result === undefined ? null : JSON.stringify(opts.result)
    const res = this.db
      .prepare(`
        UPDATE app_action_ledger
        SET outcome = ?,
            day = COALESCE(?, day),
            result_json = COALESCE(?, result_json)
        WHERE owner = ? AND app_id = ? AND action_log_id = ? AND outcome = ?
      `)
      .run(nextOutcome, opts.day ?? null, resultJson, owner, appId, actionLogId, expectedOutcome)
    return Number(res.changes) === 1
  }

  updateActionOutcome(
    owner: string,
    actionLogId: string,
    outcome: AppActionLedgerOutcome,
    result?: unknown,
    opts: { day?: string; amount?: number | null; expectedOutcome?: AppActionLedgerOutcome } = {},
  ): AppActionLedgerEntry | null {
    const resultJson = result === undefined ? null : JSON.stringify(result)
    const amountVal = opts.amount === undefined ? null : opts.amount
    if (opts.expectedOutcome) {
      this.db
        .prepare('UPDATE app_action_ledger SET outcome = ?, day = COALESCE(?, day), amount = COALESCE(?, amount), result_json = COALESCE(?, result_json) WHERE owner = ? AND action_log_id = ? AND outcome = ?')
        .run(outcome, opts.day ?? null, amountVal, resultJson, owner, actionLogId, opts.expectedOutcome)
    } else {
      this.db
        .prepare('UPDATE app_action_ledger SET outcome = ?, day = COALESCE(?, day), amount = COALESCE(?, amount), result_json = COALESCE(?, result_json) WHERE owner = ? AND action_log_id = ?')
        .run(outcome, opts.day ?? null, amountVal, resultJson, owner, actionLogId)
    }
    return this.getAction(owner, actionLogId)
  }

  listExecutingActions(owner?: string): AppActionLedgerEntry[] {
    const rows = owner
      ? (this.db.prepare("SELECT * FROM app_action_ledger WHERE owner = ? AND outcome = 'executing'").all(owner) as Array<Record<string, unknown>>)
      : (this.db.prepare("SELECT * FROM app_action_ledger WHERE outcome = 'executing'").all() as Array<Record<string, unknown>>)
    return rows.map((r) => this.mapActionRow(r))
  }

  /**
   * Settles `executing` rows left behind by a dead process. One that had already sent its request, or that may
   * have changed the paper book, ends as `unknown`; the others never got that far.
   */
  failInterruptedExecutingActions(
    owner?: string,
    shouldFailRow?: (entry: AppActionLedgerEntry) => boolean,
  ): number {
    const rows = this.listExecutingActions(owner)
    let count = 0
    for (const entry of rows) {
      if (shouldFailRow && !shouldFailRow(entry)) continue
      const sent = readSentWrite(entry.result)
      const outcome = sent || (entry.simulatedPaper && entry.amount !== null) ? 'unknown' : 'denied'
      const res = this.db
        .prepare("UPDATE app_action_ledger SET outcome = ?, result_json = ? WHERE owner = ? AND action_log_id = ? AND outcome = 'executing'")
        .run(outcome, JSON.stringify({ error: 'interrupted_during_execution', ...(sent && { _sentWrite: sent }) }), entry.owner, entry.actionLogId)
      count += Number(res.changes)
    }
    return count
  }

  listScheduledAutoUndoActions(owner?: string): AppActionLedgerEntry[] {
    const rows = owner
      ? (this.db
          .prepare("SELECT * FROM app_action_ledger WHERE owner = ? AND outcome = 'scheduled_auto_undo' ORDER BY undo_deadline_ms ASC")
          .all(owner) as Array<Record<string, unknown>>)
      : (this.db
          .prepare("SELECT * FROM app_action_ledger WHERE outcome = 'scheduled_auto_undo' ORDER BY undo_deadline_ms ASC")
          .all() as Array<Record<string, unknown>>)
    return rows.map((r) => this.mapActionRow(r))
  }

  getAction(owner: string, actionLogId: string): AppActionLedgerEntry | null {
    const row = this.db
      .prepare('SELECT * FROM app_action_ledger WHERE owner = ? AND action_log_id = ?')
      .get(owner, actionLogId) as Record<string, unknown> | undefined
    return row ? this.mapActionRow(row) : null
  }

  listActions(owner: string, appId: string, limit = 100): AppActionLedgerEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM app_action_ledger WHERE owner = ? AND app_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(owner, appId, Math.max(1, Math.min(limit, 500))) as Array<Record<string, unknown>>
    return rows.map((r) => this.mapActionRow(r))
  }

  /**
   * The oldest execution whose effect nobody has confirmed or ruled out, and which therefore holds this action back:
   * one of the same action or, for an action that moves money, any the app moved money with.
   */
  findUnresolvedAction(owner: string, appId: string, actionId: string, movesMoney: boolean): AppActionLedgerEntry | null {
    const row = this.db
      .prepare(`
        SELECT * FROM app_action_ledger
        WHERE owner = ? AND app_id = ? AND outcome = 'unknown' AND (action_id = ? OR (? = 1 AND involves_money = 1))
        ORDER BY created_at ASC LIMIT 1
      `)
      .get(owner, appId, actionId, movesMoney ? 1 : 0) as Record<string, unknown> | undefined
    return row ? this.mapActionRow(row) : null
  }

  /** Sums daily spend separately for live money (`mode='live'`) vs paper trading (`mode='paper'`). */
  getDailyMonetarySpend(
    owner: string,
    appId: string,
    day: string,
    opts: { mode?: 'live' | 'paper'; includePaper?: boolean; includePending?: boolean; currency?: string } = {},
  ): number {
    const mode = opts.mode ?? (opts.includePaper ? 'paper' : 'live')
    const outcomes = opts.includePending
      ? "('executed', 'executing', 'unknown', 'scheduled_auto_undo', 'pending_owner_approval')"
      : "('executed', 'executing', 'unknown', 'scheduled_auto_undo')"
    const modeClause = mode === 'paper'
      ? 'simulated_paper = 1 AND amount IS NOT NULL'
      : 'simulated_paper = 0 AND amount IS NOT NULL'
    const row = this.db
      .prepare(`
        SELECT COALESCE(SUM(amount), 0) AS total
        FROM app_action_ledger
        WHERE owner = ? AND app_id = ? AND day = ? AND ${modeClause} AND outcome IN ${outcomes}
          AND (? IS NULL OR currency IS NULL OR currency = ?)
      `)
      .get(owner, appId, day, opts.currency ?? null, opts.currency ?? null) as { total: number }
    return Number(row.total ?? 0)
  }

  protected mapActionRow(r: Record<string, unknown>): AppActionLedgerEntry {
    return {
      actionLogId: String(r.action_log_id),
      owner: String(r.owner),
      appId: String(r.app_id),
      actionId: String(r.action_id),
      caller: String(r.caller) as AppActionLedgerEntry['caller'],
      outcome: String(r.outcome) as AppActionLedgerOutcome,
      simulatedPaper: Number(r.simulated_paper) === 1,
      involvesMoney: Number(r.involves_money) === 1,
      currency: r.currency == null ? null : String(r.currency),
      amount: r.amount == null ? null : Number(r.amount),
      day: String(r.day),
      outboundIntentId: r.outbound_intent_id == null ? null : String(r.outbound_intent_id),
      undoDeadlineMs: r.undo_deadline_ms == null ? null : Number(r.undo_deadline_ms),
      installationId: r.installation_id == null ? null : String(r.installation_id),
      snapshotSha256: r.snapshot_sha256 == null ? null : String(r.snapshot_sha256),
      args: JSON.parse(String(r.args_json)) as Record<string, unknown>,
      result: r.result_json == null ? null : JSON.parse(String(r.result_json)),
      createdAt: Number(r.created_at),
    }
  }
}
