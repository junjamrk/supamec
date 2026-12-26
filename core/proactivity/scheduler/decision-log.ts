import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AutonomyLevel } from '../../policy/autonomy.ts'
import { ensureUnifiedInboxTimersSourcesSchema } from '../../storage/migrations/098-unified-inbox-timers-sources.ts'
import { withStoreSavepoint } from '../../storage/savepoint.ts'

export type AppProcessState = 'idle_stopped' | 'spawning' | 'running' | 'crash_backoff' | 'disabled_repeated_crash'
export interface AppPublishAuditReport { readonly passed: boolean; readonly embeddedSecretFindings: readonly string[]; readonly undeclaredEgressFindings: readonly string[]; readonly undeclaredPermissionFindings: readonly string[] }
export interface AppDataSseFrame { readonly appId: string; readonly topic: string; readonly seq: number; readonly payload: unknown; readonly pushedAtMs: number }

export type DecisionAuditKind =
  | 'wake' | 'silence' | 'interrupt' | 'defer_to_briefing' | 'adoption' | 'edit'
  | 'rejection' | 'undo' | 'auto_sent' | 'shadow_draft_match' | 'shadow_draft_mismatch' | 'missed_reply'

export interface DecisionAuditEntry {
  readonly auditId: string; readonly owner: string; readonly kind: DecisionAuditKind; readonly occurredAtMs: number
  readonly sessionId?: string; readonly sourceId?: string; readonly matterId?: string; readonly inboxId?: string
  readonly outboundIntentId?: string; readonly reviewId?: string; readonly sessionAutonomyLevel?: AutonomyLevel
  readonly rubricSpecId?: string; readonly rubricVersion?: string; readonly citedRuleOrFactIds?: readonly string[]
  readonly editDetail?: { readonly editDistanceRatio: number; readonly autoDowngraded: boolean }
  readonly shadowDraftDetail?: { readonly similarityScore: number; readonly matchedOwnerSend: boolean }
  readonly handledByOwnerBeforeAgent?: boolean; readonly tokensUsed?: number; readonly costUsd?: number; readonly note?: string
}

export interface SessionAutonomyCalibration {
  readonly sessionId: string; readonly currentLevel: AutonomyLevel; readonly recommendedLevel: AutonomyLevel
  readonly kind: 'suggest_one_click_upgrade' | 'applied_automatic_downgrade'
  readonly trigger: 'sustained_shadow_match' | 'owner_undo' | 'heavy_owner_edit'
  readonly comparedSampleCount: number; readonly shadowMatchRate?: number; readonly evaluatedAtMs: number
}

export interface DecisionWeeklyReport {
  readonly owner: string; readonly periodStartMs: number; readonly periodEndMs: number
  readonly countsByKind: Readonly<Record<DecisionAuditKind, number>>
  readonly wakeCount: number; readonly silenceCount: number; readonly interruptCount: number
  readonly adoptedCount: number; readonly editedCount: number; readonly rejectedCount: number
  readonly undoCount: number; readonly missedReplyCount: number; readonly ownerHandledFirstCount: number
  readonly shadowDraftMatchRate: number | null; readonly calibrations: readonly SessionAutonomyCalibration[]
  readonly totalTokensUsed: number; readonly totalCostUsd: number
}

export interface DecisionLogPort {
  append(entry: Omit<DecisionAuditEntry, 'auditId'> & { readonly auditId?: string }): DecisionAuditEntry
  list(owner: string, filter?: { readonly sinceMs?: number; readonly untilMs?: number; readonly kinds?: readonly DecisionAuditKind[]; readonly sessionId?: string; readonly matterId?: string; readonly limit?: number }): readonly DecisionAuditEntry[]
  buildWeeklyReport(owner: string, periodStartMs: number, periodEndMs: number): DecisionWeeklyReport
  evaluateSessionCalibration(owner: string, sessionId: string, nowMs: number): SessionAutonomyCalibration | null
}

const ALL_DECISION_KINDS: readonly DecisionAuditKind[] = [
  'wake',
  'silence',
  'interrupt',
  'defer_to_briefing',
  'adoption',
  'edit',
  'rejection',
  'undo',
  'auto_sent',
  'shadow_draft_match',
  'shadow_draft_mismatch',
  'missed_reply',
]

const AUTONOMY_LADDER: readonly AutonomyLevel[] = [
  'observe',
  'draft',
  'ask',
  'auto_undo',
  'silent_auto',
]

function stepDown(level: AutonomyLevel): AutonomyLevel {
  const idx = AUTONOMY_LADDER.indexOf(level)
  return idx > 0 ? AUTONOMY_LADDER[idx - 1]! : level
}

function stepUp(level: AutonomyLevel): AutonomyLevel {
  const idx = AUTONOMY_LADDER.indexOf(level)
  return idx >= 0 && idx < AUTONOMY_LADDER.length - 1 ? AUTONOMY_LADDER[idx + 1]! : level
}

function rowToAudit(row: Record<string, unknown>): DecisionAuditEntry {
  return {
    auditId: String(row.audit_id),
    owner: String(row.owner),
    kind: String(row.kind) as DecisionAuditKind,
    occurredAtMs: Number(row.occurred_at_ms),
    ...(row.session_id != null ? { sessionId: String(row.session_id) } : {}),
    ...(row.source_id != null ? { sourceId: String(row.source_id) } : {}),
    ...(row.matter_id != null ? { matterId: String(row.matter_id) } : {}),
    ...(row.inbox_id != null ? { inboxId: String(row.inbox_id) } : {}),
    ...(row.outbound_intent_id != null ? { outboundIntentId: String(row.outbound_intent_id) } : {}),
    ...(row.review_id != null ? { reviewId: String(row.review_id) } : {}),
    ...(row.session_autonomy_level != null ? { sessionAutonomyLevel: String(row.session_autonomy_level) as AutonomyLevel } : {}),
    ...(row.rubric_spec_id != null ? { rubricSpecId: String(row.rubric_spec_id) } : {}),
    ...(row.rubric_version != null ? { rubricVersion: String(row.rubric_version) } : {}),
    ...(typeof row.cited_ids_json === 'string' ? { citedRuleOrFactIds: JSON.parse(row.cited_ids_json) as string[] } : {}),
    ...(typeof row.edit_detail_json === 'string'
      ? { editDetail: JSON.parse(row.edit_detail_json) as NonNullable<DecisionAuditEntry['editDetail']> }
      : {}),
    ...(typeof row.shadow_draft_detail_json === 'string'
      ? { shadowDraftDetail: JSON.parse(row.shadow_draft_detail_json) as NonNullable<DecisionAuditEntry['shadowDraftDetail']> }
      : {}),
    ...(row.handled_by_owner_before_agent != null ? { handledByOwnerBeforeAgent: Number(row.handled_by_owner_before_agent) === 1 } : {}),
    ...(row.tokens_used != null ? { tokensUsed: Number(row.tokens_used) } : {}),
    ...(row.cost_usd != null ? { costUsd: Number(row.cost_usd) } : {}),
    ...(row.note != null ? { note: String(row.note) } : {}),
  }
}

/**
 * Durable SQLite decision audit log (B5) recording wakes/silences, interrupts/deferrals,
 * draft adoptions/edits/rejections/undos, shadow-draft comparisons, and missed replies.
 */
export class DecisionLogStore implements DecisionLogPort {
  private readonly db: DatabaseSync
  private readonly nowMs: () => number

  constructor(db: DatabaseSync, opts: { nowMs?: () => number } = {}) {
    this.db = db
    this.nowMs = opts.nowMs ?? (() => Date.now())
    ensureUnifiedInboxTimersSourcesSchema(this.db)
  }

  /** Passing an `auditId` makes it one fact however many places notice it. */
  append(entry: Omit<DecisionAuditEntry, 'auditId'> & { readonly auditId?: string }): DecisionAuditEntry {
    const auditId = entry.auditId?.trim() || `dec_${randomUUID()}`
    const occurredAtMs = Number.isFinite(entry.occurredAtMs) ? Math.floor(entry.occurredAtMs) : this.nowMs()
    return withStoreSavepoint(this.db, () => {
      this.db.prepare(`
        INSERT OR IGNORE INTO decision_logs (
          audit_id, owner, kind, occurred_at_ms, session_id, source_id, matter_id,
          inbox_id, outbound_intent_id, review_id, session_autonomy_level,
          rubric_spec_id, rubric_version, cited_ids_json, edit_detail_json,
          shadow_draft_detail_json, handled_by_owner_before_agent,
          tokens_used, cost_usd, note
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        auditId,
        entry.owner,
        entry.kind,
        occurredAtMs,
        entry.sessionId ?? null,
        entry.sourceId ?? null,
        entry.matterId ?? null,
        entry.inboxId ?? null,
        entry.outboundIntentId ?? null,
        entry.reviewId ?? null,
        entry.sessionAutonomyLevel ?? null,
        entry.rubricSpecId ?? null,
        entry.rubricVersion ?? null,
        entry.citedRuleOrFactIds ? JSON.stringify(entry.citedRuleOrFactIds) : null,
        entry.editDetail ? JSON.stringify(entry.editDetail) : null,
        entry.shadowDraftDetail ? JSON.stringify(entry.shadowDraftDetail) : null,
        entry.handledByOwnerBeforeAgent == null ? null : (entry.handledByOwnerBeforeAgent ? 1 : 0),
        entry.tokensUsed ?? null,
        entry.costUsd ?? null,
        entry.note ?? null,
      )
      return { ...entry, auditId, occurredAtMs }
    })
  }

  list(
    owner: string,
    filter: {
      readonly sinceMs?: number
      readonly untilMs?: number
      readonly kinds?: readonly DecisionAuditKind[]
      readonly sessionId?: string
      readonly matterId?: string
      readonly limit?: number
    } = {},
  ): readonly DecisionAuditEntry[] {
    const limit = Math.max(1, Math.min(2_000, Math.floor(filter.limit ?? 200)))
    const hasKinds = Boolean(filter.kinds && filter.kinds.length > 0)
    const kindsJson = hasKinds ? JSON.stringify(filter.kinds) : null
    const rows = this.db.prepare(`
      SELECT * FROM decision_logs
      WHERE owner = ?
        AND (? IS NULL OR occurred_at_ms >= ?)
        AND (? IS NULL OR occurred_at_ms <= ?)
        AND (? IS NULL OR session_id = ?)
        AND (? IS NULL OR matter_id = ?)
        AND (? IS NULL OR kind IN (SELECT value FROM json_each(?)))
      ORDER BY occurred_at_ms DESC, audit_id DESC
      LIMIT ?
    `).all(
      owner,
      filter.sinceMs ?? null, filter.sinceMs ?? null,
      filter.untilMs ?? null, filter.untilMs ?? null,
      filter.sessionId ?? null, filter.sessionId ?? null,
      filter.matterId ?? null, filter.matterId ?? null,
      kindsJson, kindsJson,
      limit,
    ) as Array<Record<string, unknown>>
    return rows.map(rowToAudit)
  }

  evaluateSessionCalibration(owner: string, sessionId: string, nowMs = this.nowMs()): SessionAutonomyCalibration | null {
    const lookbackMs = 14 * 86_400_000
    const recent = this.list(owner, { sessionId, sinceMs: nowMs - lookbackMs, untilMs: nowMs, limit: 100 })
    if (recent.length === 0) return null

    const currentLevel: AutonomyLevel = recent.find(r => r.sessionAutonomyLevel)?.sessionAutonomyLevel ?? 'draft'
    const latestUndo = recent.find(r => r.kind === 'undo')
    const latestHeavyEdit = recent.find(r => r.kind === 'edit' && (r.editDetail?.editDistanceRatio ?? 0) >= 0.4)
    const negative = latestUndo ?? latestHeavyEdit
    if (negative) {
      const target = stepDown(currentLevel)
      if (target !== currentLevel) {
        return {
          sessionId,
          currentLevel,
          recommendedLevel: target,
          kind: 'applied_automatic_downgrade',
          trigger: latestUndo ? 'owner_undo' : 'heavy_owner_edit',
          comparedSampleCount: recent.length,
          evaluatedAtMs: nowMs,
        }
      }
      return null
    }

    const shadowSamples = recent.filter(r => r.kind === 'shadow_draft_match' || r.kind === 'shadow_draft_mismatch')
    if (shadowSamples.length >= 5) {
      const matches = shadowSamples.filter(r => r.kind === 'shadow_draft_match').length
      const rate = matches / shadowSamples.length
      if (rate >= 0.85) {
        const target = stepUp(currentLevel)
        if (target !== currentLevel) {
          return {
            sessionId,
            currentLevel,
            recommendedLevel: target,
            kind: 'suggest_one_click_upgrade',
            trigger: 'sustained_shadow_match',
            comparedSampleCount: shadowSamples.length,
            shadowMatchRate: rate,
            evaluatedAtMs: nowMs,
          }
        }
      }
    }
    return null
  }

  buildWeeklyReport(owner: string, periodStartMs: number, periodEndMs: number): DecisionWeeklyReport {
    const counts: Record<DecisionAuditKind, number> = Object.fromEntries(
      ALL_DECISION_KINDS.map(k => [k, 0]),
    ) as Record<DecisionAuditKind, number>

    const kindRows = this.db.prepare(`
      SELECT kind, COUNT(*) AS n FROM decision_logs
      WHERE owner = ? AND occurred_at_ms >= ? AND occurred_at_ms <= ?
      GROUP BY kind
    `).all(owner, periodStartMs, periodEndMs) as Array<{ kind: DecisionAuditKind; n: number }>
    for (const r of kindRows) {
      if (r.kind in counts) counts[r.kind] = Number(r.n)
    }

    const agg = this.db.prepare(`
      SELECT
        SUM(CASE WHEN handled_by_owner_before_agent = 1 THEN 1 ELSE 0 END) AS owner_first,
        SUM(COALESCE(tokens_used, 0)) AS total_tokens,
        SUM(COALESCE(cost_usd, 0.0)) AS total_cost
      FROM decision_logs
      WHERE owner = ? AND occurred_at_ms >= ? AND occurred_at_ms <= ?
    `).get(owner, periodStartMs, periodEndMs) as {
      owner_first: number | null
      total_tokens: number | null
      total_cost: number | null
    } | undefined

    const sessionRows = this.db.prepare(`
      SELECT DISTINCT session_id FROM decision_logs
      WHERE owner = ? AND occurred_at_ms >= ? AND occurred_at_ms <= ? AND session_id IS NOT NULL
      ORDER BY session_id ASC
    `).all(owner, periodStartMs, periodEndMs) as Array<{ session_id: string }>

    const calibrations: SessionAutonomyCalibration[] = []
    for (const s of sessionRows) {
      const cal = this.evaluateSessionCalibration(owner, String(s.session_id), periodEndMs)
      if (cal) calibrations.push(cal)
    }

    const shadowTotal = counts.shadow_draft_match + counts.shadow_draft_mismatch
    return {
      owner,
      periodStartMs,
      periodEndMs,
      countsByKind: counts,
      wakeCount: counts.wake,
      silenceCount: counts.silence,
      interruptCount: counts.interrupt,
      adoptedCount: counts.adoption,
      editedCount: counts.edit,
      rejectedCount: counts.rejection,
      undoCount: counts.undo,
      missedReplyCount: counts.missed_reply,
      ownerHandledFirstCount: Number(agg?.owner_first ?? 0),
      shadowDraftMatchRate: shadowTotal > 0 ? counts.shadow_draft_match / shadowTotal : null,
      calibrations,
      totalTokensUsed: Number(agg?.total_tokens ?? 0),
      totalCostUsd: Number(agg?.total_cost ?? 0),
    }
  }
}
