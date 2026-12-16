import { z } from 'zod'
import type { BrainKind, SensitivityLevel } from './trust.ts'

export const LEARNING_SIGNAL_KINDS = [
  'draft_approved_unmodified',
  'draft_edited',
  'draft_rejected_explicit',
  'draft_expired_unattended',
  'funnel_feedback',
  'claim_corrected',
  'dream_reverted',
  'harness_trajectory',
  'verdict_violation',
  'disclosure_corrected',
] as const

export type LearningSignalKind = (typeof LEARNING_SIGNAL_KINDS)[number]
export const learningSignalKindSchema = z.enum(LEARNING_SIGNAL_KINDS)

const signalCommonSchema = z.object({
  signalId: z.string().optional(),
  owner: z.string().min(1),
  scopeKey: z.string().nullable().optional(),
  brain: z.enum(['private', 'work']).default('work'),
  sensitivity: z.enum(['normal', 'l4', 'unknown']).default('normal'),
  createdAt: z.string().optional(),
})

export const learningSignalSchema = z.discriminatedUnion('kind', [
  signalCommonSchema.extend({
    kind: z.literal('draft_approved_unmodified'),
    payload: z.object({
      draftId: z.string().optional(),
      idempotencyKey: z.string().optional(),
      contactRef: z.string().min(1),
      category: z.string().min(1),
      channel: z.string().optional(),
      unmodifiedCount: z.number().int().nonnegative().optional(),
    }).passthrough(),
  }),
  signalCommonSchema.extend({
    kind: z.literal('draft_edited'),
    payload: z.object({
      draftId: z.string().optional(),
      idempotencyKey: z.string().optional(),
      contactRef: z.string().min(1),
      category: z.string().min(1),
      originalText: z.string().optional(),
      editedText: z.string().optional(),
      diffSummary: z.string().optional(),
    }).passthrough(),
  }),
  signalCommonSchema.extend({
    kind: z.literal('draft_rejected_explicit'),
    payload: z.object({
      draftId: z.string().optional(),
      idempotencyKey: z.string().optional(),
      contactRef: z.string().min(1),
      category: z.string().min(1),
      reason: z.string().optional(),
    }).passthrough(),
  }),
  signalCommonSchema.extend({
    kind: z.literal('draft_expired_unattended'),
    payload: z.object({
      draftId: z.string().optional(),
      idempotencyKey: z.string().optional(),
      contactRef: z.string().min(1),
      category: z.string().min(1),
      ageMs: z.number().nonnegative().optional(),
    }).passthrough(),
  }),
  signalCommonSchema.extend({
    kind: z.literal('funnel_feedback'),
    payload: z.object({
      candidateId: z.string().min(1),
      action: z.enum(['promote', 'dismiss', 'mute_stream', 'mute_sender', 'mute_template']),
      stream: z.string().optional(),
      sender: z.string().optional(),
      template: z.string().optional(),
      tier: z.enum(['L0', 'L1', 'L2', 'L3']).optional(),
    }).passthrough(),
  }),
  signalCommonSchema.extend({
    kind: z.literal('claim_corrected'),
    payload: z.object({
      claimId: z.string().min(1),
      subjectId: z.string().optional(),
      predicate: z.string().optional(),
      previousValue: z.unknown().optional(),
      nextValue: z.unknown().optional(),
      reason: z.string().optional(),
    }).passthrough(),
  }),
  signalCommonSchema.extend({
    kind: z.literal('dream_reverted'),
    payload: z.object({
      dreamId: z.string().min(1),
      brain: z.enum(['private', 'work']).optional(),
      reason: z.string().optional(),
      filesChanged: z.array(z.string()).optional(),
      regressionSamplePath: z.string().optional(),
    }).passthrough(),
  }),
  signalCommonSchema.extend({
    kind: z.literal('harness_trajectory'),
    payload: z.object({
      runId: z.string().min(1),
      sessionId: z.string().min(1),
      role: z.string().optional(),
      runtimeId: z.string().optional(),
      toolsUsed: z.array(z.string()).optional(),
      outcome: z.enum(['success', 'failed', 'stopped']),
      summary: z.string().optional(),
      reusableSteps: z.array(z.string()).optional(),
    }).passthrough(),
  }),
  signalCommonSchema.extend({
    kind: z.literal('verdict_violation'),
    payload: z.object({
      codes: z.array(z.string()),
      field: z.string().optional(),
      conclusion: z.string().optional(),
      degraded: z.boolean().optional(),
      sourceRef: z.string().optional(),
    }).passthrough(),
  }),
  signalCommonSchema.extend({
    kind: z.literal('disclosure_corrected'),
    payload: z.object({
      pattern: z.string().optional(),
      label: z.string().optional(),
      action: z.enum(['hard_block', 'redact']).optional(),
      correctedText: z.string().optional(),
      scopeKey: z.string().optional(),
    }).passthrough(),
  }),
])

export type LearningSignal = z.infer<typeof learningSignalSchema>

export const PROPOSAL_KINDS = [
  'send_mode_promotion',
  'initiative_demotion',
  'dream_owner_locked',
  'person_merge',
  'skill_promote',
  'disclosure_rule',
] as const

export type ProposalKind = (typeof PROPOSAL_KINDS)[number]
export const proposalKindSchema = z.enum(PROPOSAL_KINDS)

export const PROPOSAL_STATUSES = ['open', 'accepted', 'dismissed'] as const
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number]
export const proposalStatusSchema = z.enum(PROPOSAL_STATUSES)

export interface ProposalRecord {
  proposalId: string
  owner: string
  kind: ProposalKind
  scopeKey: string
  payload: Record<string, unknown>
  status: ProposalStatus
  createdAt: number
  resolvedAt: number | null
}

export interface ProposalExecutionResult {
  applied: boolean
  detail?: string
  commitSha?: string
  skillPath?: string
}

export interface ProposalExecutor {
  applyProposal(
    proposal: ProposalRecord,
    opts?: { nowMs?: number },
  ): Promise<ProposalExecutionResult> | ProposalExecutionResult
}

export interface ProposalPort {
  listProposals(
    owner: string,
    opts?: { status?: ProposalStatus; kind?: ProposalKind; scopeKey?: string },
  ): ProposalRecord[]
  getProposal(proposalId: string): ProposalRecord | null
  createProposal(input: {
    owner: string
    kind: ProposalKind
    scopeKey: string
    payload: Record<string, unknown>
    nowMs?: number
  }): ProposalRecord
  confirmProposal(owner: string, proposalId: string, nowMs?: number): Promise<ProposalRecord | null> | ProposalRecord | null
  dismissProposal(owner: string, proposalId: string, nowMs?: number): ProposalRecord | null
}

export type { BrainKind, SensitivityLevel }
