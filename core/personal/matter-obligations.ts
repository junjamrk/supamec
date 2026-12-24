import type { DatabaseSync } from 'node:sqlite'
import type { MatterEvidence, MatterRecord, MatterStatus } from '../contracts/plan-to-nine.ts'
import { obligationSchema, type Obligation } from '../domain.ts'
import type { PersonalAgent } from './agent.ts'
import { isTerminalMatterStatus, type UpsertMatterInput } from './matters-types.ts'
import { UnifiedMatterLedger } from './matters.ts'

export type ObligationMatter = Pick<UpsertMatterInput,
  'primarySessionId' | 'sessionIds' | 'sourceIds' | 'counterpartRefs' | 'entityRefs' | 'evidence' | 'urgency' | 'summary'> & {
    readonly owner: string
    readonly origin: 'chat' | 'responsibility_loops'
    readonly data: Obligation
    readonly nowMs: number
    /** The owner took back the judgement that closed it. */
    readonly reopen?: boolean
    /** One of the owner's own rules ignores it, for as long as that rule stands. */
    readonly ruled?: boolean
  }

const STATUS: Record<Obligation['state'], MatterStatus> = {
  pending_me: 'pending_owner', waiting_other: 'waiting_other', snoozed: 'snoozed', done: 'resolved', ignored: 'ignored',
}

/**
 * A closed matter opens again only when the source moved on after the close. What the owner dismissed
 * stays dismissed until the source itself finished or let go of it and then started another round.
 */
function newRound(matter: MatterRecord, history: Obligation['history']) {
  const later = history.filter(entry => Date.parse(entry.occurredAt) > (matter.resolvedAtMs ?? 0))
  if (matter.resolutionReason !== 'owner_dismissed' && matter.resolutionReason !== 'rule_ignored') return later.length > 0
  const ended = later.findIndex(entry => entry.state === 'done' || entry.state === 'released')
  return ended >= 0 && ended < later.length - 1
}

/** Handed to someone else, or part of another matter: no longer this one, and no proof that it was finished. */
export function releaseObligation(ledger: UnifiedMatterLedger, owner: string, id: string, nowMs: number,
  reason: 'superseded' | 'merged' = 'superseded') {
  const matter = ledger.getMatter(owner, id)
  if (matter && !isTerminalMatterStatus(matter.status))
    ledger.resolveMatter({ owner, matterId: matter.matterId, status: 'ignored', reason, nowMs })
}

/**
 * Writes one request or responsibility into the matter ledger, in the transaction that recorded its
 * source fact. Every open, update, snooze, close and undo of a chat request or a source responsibility
 * comes through here, so readers of `matters` never have to consult the source tables for its state.
 */
export function recordObligation(ledger: UnifiedMatterLedger, input: ObligationMatter): MatterRecord {
  const { owner, data, nowMs } = input
  const existing = ledger.getMatter(owner, data.id)
  const status = input.ruled && data.state !== 'done' ? 'ignored' : STATUS[data.state]
  if (existing && isTerminalMatterStatus(existing.status)) {
    if (isTerminalMatterStatus(status)) return existing
    if (!input.reopen && existing.resolutionReason !== 'rule_ignored' && !newRound(existing, data.history)) return existing
  }
  const evidence: readonly MatterEvidence[] = input.evidence ?? []
  const known = new Set(existing?.evidence.map(row => row.ref))
  const until = data.state === 'snoozed' && 'time' in data.until ? Date.parse(data.until.time) : null
  const open = isTerminalMatterStatus(status) ? existing?.status : status
  const matter = ledger.upsertMatter({
    matterId: data.id, legacyOrigin: input.origin, legacyId: data.id, owner,
    title: data.conclusion, status: open ?? 'pending_owner',
    category: data.category === 'life' ? 'life' : 'work',
    urgency: input.urgency, summary: input.summary,
    primarySessionId: input.primarySessionId, sessionIds: input.sessionIds, sourceIds: input.sourceIds,
    counterpartRefs: input.counterpartRefs, entityRefs: input.entityRefs,
    dueAtMs: data.dueAt ? Date.parse(data.dueAt) : null, snoozedUntilMs: until,
    ...(data.state === 'snoozed' ? { resumeStatus: STATUS[data.resumeState] } : {}),
    evidence: evidence.filter(row => !known.has(row.ref)),
    nowMs,
  })
  if (!isTerminalMatterStatus(status)) return matter
  const closedAt = Date.parse(data.history.at(-1)?.occurredAt ?? '')
  return ledger.resolveMatter({
    owner, matterId: matter.matterId, status: status === 'ignored' ? 'ignored' : 'resolved',
    reason: input.ruled ? 'rule_ignored' : status === 'ignored' ? 'owner_dismissed' : input.origin === 'chat' ? 'completed' : 'source_resolved',
    ...(!input.ruled && Number.isFinite(closedAt) ? { resolvedAtMs: closedAt } : {}), nowMs,
  }).matter
}

/** Rewrites the matter of one source responsibility after its fact, or the owner's snooze of it, changed. */
export function recordResponsibility(db: DatabaseSync, personal: Pick<PersonalAgent, 'snoozes' | 'rules'>, id: string, nowMs: number) {
  const row = db.prepare('SELECT owner,capability,entity,phase,data FROM responsibility_loops WHERE id=?').get(id)
  if (!row) return
  const ledger = new UnifiedMatterLedger(db, { nowMs: () => nowMs })
  const owner = String(row.owner)
  if (row.phase === 'released') return releaseObligation(ledger, owner, id, nowMs)
  const data = personal.snoozes.project(obligationSchema.parse(JSON.parse(String(row.data))), nowMs)
  recordObligation(ledger, {
    owner, origin: 'responsibility_loops', data, nowMs, ruled: !!personal.rules.effect(owner, id), sourceIds: [String(row.capability)], entityRefs: [String(row.entity)],
    evidence: data.evidence.map(e => ({ sourceId: String(row.capability), ref: e.ref, observedAtMs: nowMs })),
  })
}
