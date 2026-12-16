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
  'code_review_feedback',
  'tool_policy_rejected',
  'verbal_correction',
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
      contactRef: z.string().min(1).optional(),
      category: z.string().min(1).optional(),
      originalText: z.string().nullable().optional(),
      editedText: z.string().nullable().optional(),
      originalBody: z.string().nullable().optional(),
      editedBody: z.string().nullable().optional(),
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
      runId: z.string().min(1).optional(),
      sessionId: z.string().min(1).optional(),
      role: z.string().optional(),
      runtimeId: z.string().optional(),
      goal: z.string().optional(),
      taskCategory: z.string().optional(),
      patternSlug: z.string().optional(),
      taskPattern: z.string().optional(),
      title: z.string().optional(),
      description: z.string().optional(),
      steps: z.array(z.union([z.string(), z.record(z.unknown())])).optional(),
      toolsUsed: z.array(z.string()).optional(),
      failedCallsAndFixes: z.array(
        z.union([
          z.string(),
          z.object({
            tool: z.string().optional(),
            error: z.string().optional(),
            fix: z.string().optional(),
          }).passthrough(),
        ]),
      ).optional(),
      outcome: z.enum(['success', 'satisfied', 'failed', 'stopped', 'partial']).default('success'),
      /** The run reached its end without crashing. This is not a claim that the task succeeded. */
      completed: z.boolean().optional(),
      /** Verifier verdict over typed outcome evidence. Only `verified` may train anything. */
      verdict: z.enum(['verified', 'failed', 'tentative', 'unverified']).optional(),
      evidenceIds: z.array(z.string().min(1).max(128)).max(64).optional(),
      summary: z.string().optional(),
      reusableSteps: z.array(z.string()).optional(),
      guardrails: z.array(z.string()).optional(),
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
  signalCommonSchema.extend({
    kind: z.literal('code_review_feedback'),
    payload: z.object({
      sessionId: z.string().optional(),
      runId: z.string().optional(),
      filePath: z.string().optional(),
      lineStart: z.number().int().optional(),
      lineEnd: z.number().int().optional(),
      comment: z.string().min(1),
      hunks: z.array(z.string()).optional(),
      severity: z.enum(['nit', 'suggestion', 'must_fix', 'blocker']).optional(),
      category: z.string().optional(),
    }).passthrough(),
  }),
  signalCommonSchema.extend({
    kind: z.literal('tool_policy_rejected'),
    payload: z.object({
      sessionId: z.string().optional(),
      runId: z.string().optional(),
      approvalId: z.string().optional(),
      toolName: z.string().min(1),
      argsSummary: z.string().optional(),
      reason: z.string().optional(),
      role: z.string().optional(),
    }).passthrough(),
  }),
  signalCommonSchema.extend({
    kind: z.literal('verbal_correction'),
    payload: z.object({
      message: z.string().min(1),
      target: z.enum(['style', 'coding', 'human', 'rule', 'general']).optional(),
      directive: z.string().optional(),
      sessionId: z.string().optional(),
      channel: z.string().optional(),
      patternMatched: z.string().optional(),
    }).passthrough(),
  }),
])

export type LearningSignal = z.infer<typeof learningSignalSchema>

export interface NormalizedDraftEditedPayload {
  originalText: string
  editedText: string
  diffSummary?: string
  contactRef?: string
  category?: string
}

/**
 * A trajectory may only teach when an independent verifier judged it. `completed` or
 * `outcome: 'success'` only mean the run did not crash, so they never count as success.
 */
export function isVerifiedTrajectory(payload: Readonly<Record<string, unknown>>): boolean {
  return payload.verdict === 'verified'
}

export function normalizeDraftEditedPayload(payload: Record<string, unknown>): NormalizedDraftEditedPayload {
  const rawOriginal = payload.originalText ?? payload.originalBody ?? ''
  const rawEdited = payload.editedText ?? payload.editedBody ?? ''
  const originalText = typeof rawOriginal === 'string' ? rawOriginal : String(rawOriginal ?? '')
  const editedText = typeof rawEdited === 'string' ? rawEdited : String(rawEdited ?? '')
  return {
    originalText,
    editedText,
    ...(typeof payload.diffSummary === 'string' && payload.diffSummary.trim()
      ? { diffSummary: payload.diffSummary.trim() }
      : {}),
    ...(typeof payload.contactRef === 'string' && payload.contactRef.trim()
      ? { contactRef: payload.contactRef.trim() }
      : {}),
    ...(typeof payload.category === 'string' && payload.category.trim()
      ? { category: payload.category.trim() }
      : {}),
  }
}

export function normalizeLearningSignal(raw: unknown): LearningSignal {
  const parsed = learningSignalSchema.parse(raw)
  if (parsed.kind === 'draft_edited') {
    const norm = normalizeDraftEditedPayload(parsed.payload as Record<string, unknown>)
    return {
      ...parsed,
      payload: {
        ...parsed.payload,
        originalText: norm.originalText,
        editedText: norm.editedText,
        originalBody: norm.originalText,
        editedBody: norm.editedText,
      },
    }
  }
  return parsed
}

export const PROPOSAL_KINDS = [
  'initiative_demotion',
  'dream_owner_locked',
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
