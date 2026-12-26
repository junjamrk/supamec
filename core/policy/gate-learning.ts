import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { OutboundError } from '../outbound/intent-types.ts'
import {
  DEMOTION_CONSECUTIVE_REJECTIONS,
  type InitiativeLevel,
  type LearningProposalKind,
  type LearningProposalRecord,
  type LearningProposalStatus,
  type ScopeKey,
} from './gate-rules.ts'

export function mapLearningProposal(row: Record<string, unknown>): LearningProposalRecord {
  return {
    proposalId: String(row.proposal_id),
    owner: String(row.owner),
    kind: String(row.kind) as LearningProposalKind,
    scopeKey: String(row.scope_key),
    payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
    status: String(row.status) as LearningProposalStatus,
    createdAt: Number(row.created_at),
    resolvedAt: row.resolved_at == null ? null : Number(row.resolved_at),
  }
}

export function evaluateExplicitRejectionStreak(opts: {
  db: DatabaseSync
  owner: string
  scopeKey: ScopeKey
  nowMs: number
  signalId: string
  currentLevel: InitiativeLevel
  setInitiativeDial: (nextLevel: InitiativeLevel) => void
}): { signalId: string; demoted: boolean; previousLevel: InitiativeLevel; nextLevel: InitiativeLevel; proposal: LearningProposalRecord | null } {
  const { db, owner, scopeKey, nowMs, signalId, currentLevel } = opts
  const lastDemotion = db.prepare("SELECT created_at FROM learning_proposals WHERE owner = ? AND scope_key = ? AND kind = 'initiative_demotion' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(owner, scopeKey) as { created_at?: number } | undefined
  const afterIso = lastDemotion?.created_at != null ? new Date(Number(lastDemotion.created_at)).toISOString() : ''
  const recentDecisions = db.prepare("SELECT signal_id, kind, created_at FROM learning_signals WHERE owner = ? AND scope_key = ? AND kind IN ('draft_approved_unmodified', 'draft_edited', 'draft_rejected_explicit') AND (? = '' OR created_at > ?) ORDER BY created_at DESC, rowid DESC LIMIT ?").all(owner, scopeKey, afterIso, afterIso, DEMOTION_CONSECUTIVE_REJECTIONS)
  const isStreak = recentDecisions.length >= DEMOTION_CONSECUTIVE_REJECTIONS && recentDecisions.every(r => String(r.kind) === 'draft_rejected_explicit')
  if (!isStreak) return { signalId, demoted: false, previousLevel: currentLevel, nextLevel: currentLevel, proposal: null }

  const nextLevel = Math.max(0, currentLevel - 1) as InitiativeLevel
  opts.setInitiativeDial(nextLevel)
  const proposalId = `prop_${randomUUID()}`
  const payload = { previousLevel: currentLevel, nextLevel, consecutiveRejections: DEMOTION_CONSECUTIVE_REJECTIONS, triggerSignalIds: recentDecisions.map(r => String(r.signal_id)), reason: 'three_consecutive_explicit_rejections' }
  db.prepare("INSERT INTO learning_proposals (proposal_id, owner, kind, scope_key, payload_json, status, created_at, resolved_at) VALUES (?, ?, 'initiative_demotion', ?, ?, 'accepted', ?, ?)").run(proposalId, owner, scopeKey, JSON.stringify(payload), nowMs, nowMs)
  const row = db.prepare('SELECT * FROM learning_proposals WHERE proposal_id = ?').get(proposalId)
  return { signalId, demoted: true, previousLevel: currentLevel, nextLevel, proposal: row ? mapLearningProposal(row) : null }
}

export function resolveProposalRecord(
  db: DatabaseSync,
  owner: string,
  proposalId: string,
  action: 'accepted' | 'dismissed',
  nowMs: number,
): LearningProposalRecord {
  const row = db.prepare('SELECT * FROM learning_proposals WHERE proposal_id = ?').get(proposalId)
  const existing = row ? mapLearningProposal(row) : null
  if (!existing || existing.owner !== owner) throw new OutboundError(404, 'not_found', `Learning proposal not found: ${proposalId}`)
  if (existing.status !== 'open') return existing
  db.prepare('UPDATE learning_proposals SET status = ?, resolved_at = ? WHERE proposal_id = ?').run(action, nowMs, proposalId)
  return mapLearningProposal(db.prepare('SELECT * FROM learning_proposals WHERE proposal_id = ?').get(proposalId)!)
}
