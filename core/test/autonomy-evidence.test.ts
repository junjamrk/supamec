import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { autonomyCellKey, autonomyHistory } from '../policy/autonomy-history.ts'
import type { OutboundIntentRecord } from '../outbound/intent-types.ts'
import { canClose, canTrainRule, evidenceTier, judgeEvidence, outcomeEvidenceSchema, type OutcomeEvidence } from '../evidence/outcome.ts'
import { undisclosableSources } from '../outbound/audience-grants.ts'
import { capPlanByAutonomy } from '../outbound/autonomy-cap.ts'
import type { SendTransportPlan } from '../outbound/send-plan.ts'
import { legacySendModeToken, parseAgentSessionLevel, resolveAutonomy, suggestRaise } from '../policy/autonomy.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { migrate } from '../storage/migrate.ts'
import { MIGRATIONS } from '../storage/migrations/index.ts'

const base = { subject: 'loop-1', observedAt: 1, source: 'test' }

describe('typed outcome evidence', () => {
  it('derives tier from kind and lets only machine success close a loop', () => {
    const claim: OutcomeEvidence = { kind: 'agent_claim', ...base, claim: 'done' }
    const sent: OutcomeEvidence = { kind: 'owner_sent', ...base, edited: false }
    const green: OutcomeEvidence = { kind: 'test_run', ...base, command: 'npm test', exitCode: 0, rerunByHost: true }
    const red: OutcomeEvidence = { ...green, exitCode: 1 }
    assert.equal(evidenceTier(claim), 'unverified')
    assert.equal(judgeEvidence([claim]).state, 'unverified')
    assert.equal(judgeEvidence([claim, sent]).state, 'tentative')
    assert.equal(canClose(judgeEvidence([claim, sent])), false)
    assert.equal(canClose(judgeEvidence([claim, green])), true)
    assert.equal(judgeEvidence([green, red]).state, 'failed')
    assert.equal(canTrainRule(judgeEvidence([red])), true)
    assert.equal(judgeEvidence([sent, { kind: 'owner_undid', ...base }]).state, 'unverified')
  })

  it('treats a commit without a passing check as tentative', () => {
    const commit = outcomeEvidenceSchema.parse({ kind: 'commit', ...base, sha: 'a'.repeat(40), diffIdentity: 'd1' })
    const green: OutcomeEvidence = { kind: 'test_run', ...base, command: 'npm test', exitCode: 0, rerunByHost: true }
    assert.deepEqual([judgeEvidence([commit]).state, judgeEvidence([commit]).tier], ['tentative', 'machine'])
    assert.equal(canClose(judgeEvidence([commit])), false)
    assert.equal(judgeEvidence([commit, green]).state, 'verified')
  })
})

describe('autonomy matrix', () => {
  it('runs local work alone and asks before anything leaves the machine', () => {
    assert.equal(resolveAutonomy(undefined, 'local_work', 'self').level, 'silent_auto')
    assert.equal(resolveAutonomy(undefined, 'group_post', 'group').level, 'ask')
    assert.equal(resolveAutonomy(undefined, 'draft', 'external').level, 'draft')
  })

  it('caps the owner setting for a weak model, red lines and untrusted input', () => {
    const matrix = { reply_1to1: { known_1to1: 'silent_auto' as const } }
    assert.equal(resolveAutonomy(matrix, 'reply_1to1', 'known_1to1').level, 'silent_auto')
    const degraded = resolveAutonomy(matrix, 'reply_1to1', 'known_1to1', { modelTier: 'degraded' })
    assert.equal(degraded.level, 'ask')
    assert.deepEqual(degraded.cappedBy, ['model_degraded'])
    assert.equal(resolveAutonomy(matrix, 'reply_1to1', 'known_1to1', { modelTier: 'unsupported' }).level, 'draft')
    assert.equal(resolveAutonomy(matrix, 'reply_1to1', 'known_1to1', { untrustedInput: true }).level, 'ask')
  })

  it('reads legacy send-mode tokens by behaviour and suggests a raise only after a clean streak', () => {
    assert.equal(parseAgentSessionLevel('strict'), 'observe')
    assert.equal(parseAgentSessionLevel('auto-60s'), 'auto_undo')
    assert.equal(parseAgentSessionLevel('draft'), 'ask')
    assert.equal(legacySendModeToken('silent_auto'), 'auto-silent')
    const clean = Array.from({ length: 20 }, () => ({ approvedUnchanged: true, undone: false }))
    assert.equal(suggestRaise(clean, 'ask'), 'auto_undo')
    assert.equal(suggestRaise([...clean.slice(1), { approvedUnchanged: true, undone: true }], 'ask'), null)
  })

  it('persists cells in the policy store and caps agent plans by them', () => {
    const db = new DatabaseSync(':memory:')
    migrate(db, MIGRATIONS)
    const gate = new UnifiedPolicyGate(db, { nowMs: () => 1 })
    const plan: SendTransportPlan = { level: 'silent_auto', requiresHumanApproval: false, channel: 'im', command: 'pack',
      appendAiCloneSuffix: false, suffix: '', jitterMs: 0 }
    assert.equal(capPlanByAutonomy(gate, 'me', plan, { action: 'reply_1to1', audience: 'known_1to1' }).plan.level, 'silent_auto')
    gate.setAutonomy('me', 'reply_1to1', 'known_1to1', 'ask')
    const capped = capPlanByAutonomy(gate, 'me', plan, { action: 'reply_1to1', audience: 'known_1to1' }).plan
    assert.equal(capped.level, 'ask')
    assert.equal(capped.requiresHumanApproval, true)
    gate.setAutonomy('me', 'reply_1to1', 'known_1to1', 'observe')
    assert.throws(() => capPlanByAutonomy(gate, 'me', plan, { action: 'reply_1to1', audience: 'known_1to1' }))
    gate.setAutonomy('me', 'reply_1to1', 'known_1to1', null)
    assert.equal(gate.resolveAutonomy('me', 'reply_1to1', 'known_1to1').source, 'factory')
  })
})

describe('audience grants', () => {
  it('hides evidence from conversations the recipients are not all members of', () => {
    const db = new DatabaseSync(':memory:')
    migrate(db, MIGRATIONS)
    const at = new Date(0).toISOString()
    const conv = (ref: string, members: string[]) => {
      db.prepare('INSERT INTO conversations VALUES (?,?,?,?)').run(ref, JSON.stringify({ ref, kind: 'group', title: ref, members }), at, at)
      db.prepare('INSERT INTO stream_alias VALUES (?,?,?,?)').run(ref, ref, at, at)
    }
    conv('ref:x/t/conversation/team', ['ref:x/t/participant/a', 'ref:x/t/participant/b'])
    conv('ref:x/t/conversation/leads', ['ref:x/t/participant/a'])
    const provenance = [
      { kind: 'conversation' as const, ref: 'ref:x/t/conversation/team', sensitivity: 'normal' as const },
      { kind: 'conversation' as const, ref: 'ref:x/t/conversation/leads', sensitivity: 'normal' as const },
      { kind: 'conversation' as const, ref: 'ref:x/t/conversation/unknown', sensitivity: 'normal' as const },
    ]
    const hidden = undisclosableSources(db, 'ref:x/t/conversation/dm-b', ['ref:x/t/participant/b'], provenance)
    assert.deepEqual(hidden, ['ref:x/t/conversation/leads', 'ref:x/t/conversation/unknown'])
  })
})

describe('autonomy history', () => {
  const intent = (over: Partial<OutboundIntentRecord>) => ({
    targetKind: 'dm', op: { kind: 'send', text: 'hi' }, draftRevision: 1, state: 'confirmed', approvedAt: 1,
    audienceWarnings: [], redLines: [], ...over,
  }) as OutboundIntentRecord

  it('suggests one level up only after a clean streak, and never for pending or warned sends', () => {
    const clean = Array.from({ length: 20 }, () => intent({}))
    const history = autonomyHistory([...clean, intent({ approvedAt: null, state: 'draft' })])
    const cell = history.get(autonomyCellKey('reply_1to1', 'known_1to1')) ?? []
    assert.equal(cell.length, 20)
    assert.equal(suggestRaise(cell, 'ask'), 'auto_undo')
    const edited = autonomyHistory([...clean.slice(1), intent({ draftRevision: 2 })]).get(autonomyCellKey('reply_1to1', 'known_1to1')) ?? []
    assert.equal(suggestRaise(edited, 'ask'), null)
    const warned = autonomyHistory([intent({ audienceWarnings: [{} as never] })])
    assert.ok(warned.has(autonomyCellKey('reply_1to1', 'external')))
  })
})
