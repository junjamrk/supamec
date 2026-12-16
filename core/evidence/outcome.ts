import { immutableSet } from '../sdk/collections.ts'
import { createHash } from 'node:crypto'
import { z } from 'zod'

/**
 * Typed outcome evidence shared by executors, verifiers, the loop ledger and the learner.
 *
 * Tier is a pure function of kind: producers never choose their own tier.
 *  - machine:    checkable fact gathered by the host (read-back, commit SHA, host re-run test). Closes loops, trains rules.
 *  - behavior:   what the owner did (sent the draft, edited it, undid it). Tentative close and reversible ranking only.
 *  - unverified: someone's claim (agent says done, provider accepted). Display only.
 */
export type EvidenceTier = 'machine' | 'behavior' | 'unverified'

const text = z.string().trim().min(1).max(2048)
const sha = z.string().regex(/^[0-9a-f]{7,64}$/u)
const ms = z.number().int().nonnegative()

const common = {
  /** Loop, run or intent this evidence is about. */
  subject: text,
  observedAt: ms,
  /** Stable pointer to where the fact can be re-checked (event id, URL, worktree path, receipt ref). */
  source: text,
}

export const outcomeEvidenceSchema = z.discriminatedUnion('kind', [
  // machine
  z.object({ kind: z.literal('read_back'), ...common, reference: text, version: text }).strict(),
  z.object({ kind: z.literal('commit'), ...common, sha, branch: text.optional(), diffIdentity: text.optional() }).strict(),
  z.object({ kind: z.literal('diff'), ...common, diffIdentity: text, files: z.array(text).max(2000) }).strict(),
  z.object({ kind: z.literal('test_run'), ...common, command: text, exitCode: z.number().int(), rerunByHost: z.literal(true), sha: sha.optional() }).strict(),
  z.object({ kind: z.literal('review_state'), ...common, state: z.enum(['approved', 'changes_requested', 'merged', 'closed']), reviewer: text.optional() }).strict(),
  z.object({ kind: z.literal('follow_up_event'), ...common, eventId: text, anchor: text }).strict(),
  // behavior
  z.object({ kind: z.literal('owner_sent'), ...common, edited: z.boolean() }).strict(),
  z.object({ kind: z.literal('owner_undid'), ...common }).strict(),
  z.object({ kind: z.literal('owner_dismissed'), ...common }).strict(),
  z.object({ kind: z.literal('owner_handled_elsewhere'), ...common, eventId: text }).strict(),
  // unverified
  z.object({ kind: z.literal('agent_claim'), ...common, claim: text }).strict(),
  z.object({ kind: z.literal('provider_accepted'), ...common, reference: text.optional() }).strict(),
])
export type OutcomeEvidence = z.infer<typeof outcomeEvidenceSchema>
export type OutcomeEvidenceKind = OutcomeEvidence['kind']

const TIER: Readonly<Record<OutcomeEvidenceKind, EvidenceTier>> = Object.freeze({
  read_back: 'machine', commit: 'machine', diff: 'machine', test_run: 'machine', review_state: 'machine', follow_up_event: 'machine',
  owner_sent: 'behavior', owner_undid: 'behavior', owner_dismissed: 'behavior', owner_handled_elsewhere: 'behavior',
  agent_claim: 'unverified', provider_accepted: 'unverified',
})

export function evidenceTier(e: Pick<OutcomeEvidence, 'kind'>): EvidenceTier {
  return TIER[e.kind]
}

/** A machine fact that also says the work succeeded (a red test is machine evidence of failure). */
export function isPositiveMachineEvidence(e: OutcomeEvidence): boolean {
  switch (e.kind) {
    case 'read_back': case 'commit': case 'diff': case 'follow_up_event': return true
    case 'test_run': return e.exitCode === 0
    case 'review_state': return e.state === 'approved' || e.state === 'merged'
    default: return false
  }
}

/** Proves a change exists, not that it works: a commit alone never verifies code. */
const CHANGE_ONLY: ReadonlySet<OutcomeEvidenceKind> = immutableSet(['commit', 'diff'])

export type Verdict =
  | { state: 'verified', tier: 'machine', evidence: OutcomeEvidence[] }
  | { state: 'failed', tier: 'machine', evidence: OutcomeEvidence[] }
  | { state: 'tentative', tier: 'machine' | 'behavior', evidence: OutcomeEvidence[] }
  | { state: 'unverified', tier: 'unverified', evidence: OutcomeEvidence[] }

/**
 * Folds evidence into one verdict. Machine failure wins over everything, then a passing machine check
 * (read-back, green tests, approval, follow-up). A bare commit or diff is only tentative. Then owner
 * behaviour (an undo is a negative behaviour signal and never closes), then claims.
 */
export function judgeEvidence(evidence: readonly OutcomeEvidence[]): Verdict {
  const all = evidence.map(e => outcomeEvidenceSchema.parse(e))
  const machine = all.filter(e => evidenceTier(e) === 'machine')
  const failed = machine.filter(e => !isPositiveMachineEvidence(e))
  if (failed.length) return { state: 'failed', tier: 'machine', evidence: all }
  if (machine.some(e => !CHANGE_ONLY.has(e.kind))) return { state: 'verified', tier: 'machine', evidence: all }
  if (machine.length) return { state: 'tentative', tier: 'machine', evidence: all }
  const behavior = all.filter(e => evidenceTier(e) === 'behavior')
  if (behavior.length && !behavior.some(e => e.kind === 'owner_undid' || e.kind === 'owner_dismissed')) {
    return { state: 'tentative', tier: 'behavior', evidence: all }
  }
  return { state: 'unverified', tier: 'unverified', evidence: all }
}

/** Only machine-verified success may close a loop for good or count toward rule promotion. */
export const canClose = (v: Verdict) => v.state === 'verified'
export const canTrainRule = (v: Verdict) => v.state === 'verified' || v.state === 'failed'
export const canAdjustPreference = (v: Verdict) => v.tier === 'machine' || v.tier === 'behavior'

export function evidenceId(e: OutcomeEvidence): string {
  return createHash('sha256').update(JSON.stringify([e.kind, e.subject, e.source, e.observedAt])).digest('hex').slice(0, 32)
}
