import type { DatabaseSync } from 'node:sqlite'
import type { ProactiveKind, ProactiveLevel, ProactiveProposal, WorkflowStateKind, AudienceScope } from '../perception/types.ts'
import type { AttentionDecision } from './attention.ts'
import type { CandidateThought } from './perception-thoughts.ts'

const BACKOFF_SCHEDULE_MS = [
  60 * 60_000,       // 1st fast dismissal: 1h
  4 * 60 * 60_000,   // 2nd fast dismissal: 4h
  24 * 60 * 60_000,  // 3rd fast dismissal: 24h
  7 * 86_400_000,    // 4th+ fast dismissal: 7d
] as const

export function proposalDedupeKey(situation: string | null, kind: string, refs: readonly string[], time: number): string {
  const boundary = kind === 'jit_context_surfacing' || kind === 'stuck_thrashing_assist'
  return JSON.stringify([situation, kind, [...refs].sort(), boundary ? time : null])
}

export class AttentionProposals {
  private readonly db: DatabaseSync
  constructor(db: DatabaseSync) { this.db = db }

  atomic<T>(commit: () => T): T {
    this.db.exec('SAVEPOINT attention_proposal')
    try {
      const result = commit()
      this.db.exec('RELEASE attention_proposal')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK TO attention_proposal')
      this.db.exec('RELEASE attention_proposal')
      throw error
    }
  }

  hasSeen(owner: string, key: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM attention_proposals WHERE owner=? AND dedupe_key=?').get(owner, key))
  }

  bufferedCount(owner: string): number {
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM attention_proposals WHERE owner=? AND deferred_order IS NOT NULL AND status='active'").get(owner)?.n)
  }

  isDeferred(owner: string, id: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM attention_proposals WHERE owner=? AND proposal_id=? AND deferred_order IS NOT NULL AND status='active'").get(owner,id))
  }

  release(owner: string): ProactiveProposal[] {
    const rows = this.db.prepare("SELECT * FROM attention_proposals WHERE owner=? AND deferred_order IS NOT NULL AND status='active' ORDER BY deferred_order, proposal_id").all(owner)
    this.db.prepare('UPDATE attention_proposals SET deferred_order=NULL WHERE owner=? AND deferred_order IS NOT NULL').run(owner)
    return rows.map(row => this.mapProposalRow(row))
  }

  cancelActiveProposalsForSituation(
    owner: string,
    situationId: string,
    reason: string,
    nowMs = Date.now(),
    affected?: { evidence?: readonly string[]; audiences?: readonly string[] },
  ): string[] {
    const active = this.db
      .prepare(
        `SELECT proposal_id FROM attention_proposals WHERE owner=? AND situation_id=? AND status='active'
          AND (? = 1 OR target_audience_scope IN (SELECT value FROM json_each(?)) OR EXISTS (
            SELECT 1 FROM json_each(evidence_refs_json) AS e JOIN json_each(?) AS affected ON affected.value=e.value
          ))`,
      )
      .all(owner, situationId, Number(affected === undefined), JSON.stringify(affected?.audiences ?? []), JSON.stringify(affected?.evidence ?? [])) as Array<{ proposal_id: string }>
    if (active.length === 0) return []
    const stmt = this.db.prepare(
      "UPDATE attention_proposals SET deferred_order = NULL, status = 'cancelled_oob', cancelled_reason = ?, updated_at = ? WHERE proposal_id = ?",
    )
    const ids: string[] = []
    for (const row of active) {
      stmt.run(reason, nowMs, row.proposal_id)
      ids.push(String(row.proposal_id))
    }
    return ids
  }

  applyFeedback(input: {
    owner: string
    proposalId: string
    outcome: 'proposal_accepted' | 'proposal_edited' | 'proposal_fast_dismissed' | 'proposal_unattended_expired'
    dwellMs?: number
    editDistanceRatio?: number
    nowMs?: number
  }): boolean {
    const now = input.nowMs ?? Date.now()
    const row = this.db
      .prepare("SELECT kind, situation_id FROM attention_proposals WHERE proposal_id = ? AND owner = ? AND status='active'")
      .get(input.proposalId, input.owner) as { kind?: string; situation_id?: string | null } | undefined
    if (!row?.kind) return false

    const nextStatus =
      input.outcome === 'proposal_accepted' || input.outcome === 'proposal_edited'
        ? 'accepted'
        : input.outcome === 'proposal_fast_dismissed'
          ? 'dismissed'
          : 'expired'

    this.db
      .prepare('UPDATE attention_proposals SET deferred_order = NULL, status = ?, updated_at = ? WHERE proposal_id = ?')
      .run(nextStatus, now, input.proposalId)

    const patternKey = String(row.kind)
    const post = this.getOrInitPosterior(input.owner, patternKey, now)

    if (input.outcome === 'proposal_accepted') {
      this.db
        .prepare(
          `UPDATE attention_pattern_state
           SET alpha = alpha + 1.2, consecutive_dismissals = 0, cooldown_until = 0, updated_at = ?
           WHERE owner = ? AND pattern_key = ?`,
        )
        .run(now, input.owner, patternKey)
    } else if (input.outcome === 'proposal_edited') {
      const heavyRewrite = (input.editDistanceRatio ?? 0) > 0.45
      this.db
        .prepare(
          `UPDATE attention_pattern_state
           SET alpha = alpha + ?, beta = beta + ?, consecutive_dismissals = 0, updated_at = ?
           WHERE owner = ? AND pattern_key = ?`,
        )
        .run(heavyRewrite ? 0.3 : 0.8, heavyRewrite ? 0.7 : 0.1, now, input.owner, patternKey)
    } else if (input.outcome === 'proposal_fast_dismissed' || (input.dwellMs !== undefined && input.dwellMs < 2500)) {
      const streak = post.consecutiveDismissals + 1
      const backoffMs = BACKOFF_SCHEDULE_MS[Math.min(streak - 1, BACKOFF_SCHEDULE_MS.length - 1)]!
      this.db
        .prepare(
          `UPDATE attention_pattern_state
           SET beta = beta + 2.0, consecutive_dismissals = ?, cooldown_until = ?, updated_at = ?
           WHERE owner = ? AND pattern_key = ?`,
        )
        .run(streak, now + backoffMs, now, input.owner, patternKey)
    } else {
      // Unattended expiry -> mild negative signal
      this.db
        .prepare(
          `UPDATE attention_pattern_state
           SET beta = beta + 0.5, updated_at = ?
           WHERE owner = ? AND pattern_key = ?`,
        )
        .run(now, input.owner, patternKey)
    }
    return true
  }

  getProposal(owner: string, proposalId: string): ProactiveProposal | null {
    const row = this.db.prepare('SELECT * FROM attention_proposals WHERE owner=? AND proposal_id=?').get(owner, proposalId)
    return row ? this.mapProposalRow(row) : null
  }

  listProposals(
    owner: string,
    opts: { statuses?: readonly ProactiveProposal['status'][] } = {},
  ): ProactiveProposal[] {
    const rows = this.db
      .prepare('SELECT * FROM attention_proposals WHERE owner = ? ORDER BY created_at DESC')
      .all(owner)
      .map((r) => this.mapProposalRow(r))
    if (opts.statuses && opts.statuses.length > 0) {
      return rows.filter((p) => opts.statuses!.includes(p.status))
    }
    return rows
  }

  save(thought: CandidateThought, workflowState: WorkflowStateKind, level: ProactiveLevel, imScore: number,
    decision: AttentionDecision, proposalId: string, dedupeKey: string, deferred: boolean): ProactiveProposal {
    const netUtility = decision.netUtility
    const deferredOrder = deferred ? Number(this.db.prepare('SELECT COALESCE(MAX(deferred_order),0)+1 AS n FROM attention_proposals WHERE owner=?').get(thought.owner)?.n) : null
    this.db
      .prepare(
        `INSERT INTO attention_proposals(
          proposal_id, owner, situation_id, kind, level, title, rationale,
          suggested_draft, target_audience_scope, evidence_refs_json, soft_edge_tainted,
          redline_flags_json, im_score, net_utility, workflow_state, status,
          cancelled_reason, created_at, updated_at, dedupe_key, decision_channel, confidence, deferred_order
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        proposalId,
        thought.owner,
        thought.situationId,
        thought.kind,
        level,
        thought.title,
        thought.rationale,
        thought.suggestedDraft,
        thought.targetAudienceScope,
        JSON.stringify(thought.evidenceRefs),
        thought.softEdgeTainted ? 1 : 0,
        JSON.stringify(thought.redlineFlags),
        imScore,
        netUtility,
        workflowState,
        thought.timestampMs,
        thought.timestampMs, dedupeKey, decision.channel, decision.confidence, deferredOrder,
      )

    const saved = this.mapProposalRow(
      this.db.prepare('SELECT * FROM attention_proposals WHERE proposal_id = ?').get(proposalId) as Record<
        string,
        unknown
      >,
    )
    return saved
  }

  getOrInitPosterior(
    owner: string,
    patternKey: string,
    nowMs: number,
  ): { alpha: number; beta: number; consecutiveDismissals: number; cooldownUntil: number } {
    const row = this.db
      .prepare('SELECT * FROM attention_pattern_state WHERE owner = ? AND pattern_key = ?')
      .get(owner, patternKey) as Record<string, unknown> | undefined
    if (row) {
      return {
        alpha: Number(row.alpha),
        beta: Number(row.beta),
        consecutiveDismissals: Number(row.consecutive_dismissals),
        cooldownUntil: Number(row.cooldown_until),
      }
    }
    this.db
      .prepare(
        `INSERT INTO attention_pattern_state(owner, pattern_key, alpha, beta, consecutive_dismissals, cooldown_until, updated_at)
         VALUES (?, ?, 3.0, 1.5, 0, 0, ?)`,
      )
      .run(owner, patternKey, nowMs)
    return { alpha: 3.0, beta: 1.5, consecutiveDismissals: 0, cooldownUntil: 0 }
  }

  private mapProposalRow(r: Record<string, unknown>): ProactiveProposal {
    return {
      proposalId: String(r.proposal_id),
      owner: String(r.owner),
      situationId: r.situation_id == null ? null : String(r.situation_id),
      kind: String(r.kind) as ProactiveKind,
      level: String(r.level) as ProactiveLevel,
      title: String(r.title),
      rationale: String(r.rationale),
      suggestedDraft: r.suggested_draft == null ? null : String(r.suggested_draft),
      targetAudienceScope: r.target_audience_scope == null ? null : (String(r.target_audience_scope) as AudienceScope),
      evidenceRefs: JSON.parse(String(r.evidence_refs_json ?? '[]')) as string[],
      softEdgeTainted: Number(r.soft_edge_tainted) === 1,
      redlineFlags: JSON.parse(String(r.redline_flags_json ?? '[]')) as string[],
      intrinsicMotivationScore: Number(r.im_score),
      netUtility: Number(r.net_utility),
      workflowStateAtEmit: String(r.workflow_state) as WorkflowStateKind,
      status: String(r.status) as ProactiveProposal['status'],
      createdAt: Number(r.created_at),
      ...(r.cancelled_reason == null ? {} : { cancelledReason: String(r.cancelled_reason) }),
    }
  }
}
