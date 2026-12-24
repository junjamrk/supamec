import { z } from 'zod'
import type { LearningSignalRecord } from '../claims-store.ts'
import type { BrainKind } from '../trust.ts'

export const EXPEL_INITIAL_SCORE = 2
export const READD_BLOCK_DAYS = 14
export const ORCA_MAX_TRUTH_LOSS_RATIO = 0.25
export const SKILL_CANDIDATE_MIN_RUNS = 2

export const ACE_DELTA_OPS = [
  'ADD_BULLET',
  'UPDATE_BULLET',
  'APPEND_TIMELINE',
  'PROPOSE_LOCKED_CHANGE',
  'UPVOTE_RULE',
  'DOWNVOTE_RULE',
] as const

export type AceDeltaOpKind = (typeof ACE_DELTA_OPS)[number]

export const addBulletDeltaSchema = z.object({
  op: z.literal('ADD_BULLET'),
  slug: z.string().trim().min(1).max(160),
  title: z.string().trim().min(1).max(160).optional(),
  sectionHeading: z.string().trim().min(1).max(120).optional(),
  bulletId: z.string().trim().min(1).max(64).optional(),
  text: z.string().trim().min(1).max(4_000),
  score: z.number().int().min(1).max(100).optional(),
  sourceRef: z.string().trim().max(240).optional(),
  wikilinks: z.array(z.string().trim().min(1).max(160)).max(24).optional(),
  sensitivity: z.enum(['normal', 'l4', 'unknown']).optional(),
  appliesTo: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
})

export const updateBulletDeltaSchema = z.object({
  op: z.literal('UPDATE_BULLET'),
  slug: z.string().trim().min(1).max(160),
  lineAnchor: z.string().trim().min(1).max(64).optional(),
  bulletId: z.string().trim().min(1).max(64).optional(),
  matchText: z.string().trim().min(1).max(400).optional(),
  newText: z.string().trim().min(1).max(4_000),
  sourceRef: z.string().trim().max(240).optional(),
  reason: z.string().trim().max(400).optional(),
})

export const appendTimelineDeltaSchema = z.object({
  op: z.literal('APPEND_TIMELINE'),
  slug: z.string().trim().min(1).max(160),
  title: z.string().trim().min(1).max(160).optional(),
  entry: z.string().trim().min(1).max(2_000),
  sourceRef: z.string().trim().max(240).optional(),
  sensitivity: z.enum(['normal', 'l4', 'unknown']).optional(),
  wikilinks: z.array(z.string().trim().min(1).max(160)).max(24).optional(),
})

export const proposeLockedChangeDeltaSchema = z.object({
  op: z.literal('PROPOSE_LOCKED_CHANGE'),
  slug: z.string().trim().min(1).max(160),
  proposedChange: z.string().trim().min(1).max(4_000),
  reason: z.string().trim().min(1).max(600).default('dream_proposed_update'),
  sourceRef: z.string().trim().max(240).optional(),
})

export const upvoteRuleDeltaSchema = z.object({
  op: z.literal('UPVOTE_RULE'),
  slug: z.string().trim().min(1).max(160),
  lineAnchor: z.string().trim().min(1).max(64).optional(),
  bulletId: z.string().trim().min(1).max(64).optional(),
  matchText: z.string().trim().min(1).max(400).optional(),
  claimId: z.string().trim().min(1).max(120).optional(),
  delta: z.number().int().min(1).max(5).optional(),
})

export const downvoteRuleDeltaSchema = z.object({
  op: z.literal('DOWNVOTE_RULE'),
  slug: z.string().trim().min(1).max(160),
  lineAnchor: z.string().trim().min(1).max(64).optional(),
  bulletId: z.string().trim().min(1).max(64).optional(),
  matchText: z.string().trim().min(1).max(400).optional(),
  claimId: z.string().trim().min(1).max(120).optional(),
  delta: z.number().int().min(1).max(5).optional(),
  reason: z.string().trim().max(400).optional(),
})

export const aceDeltaOperationSchema = z.discriminatedUnion('op', [
  addBulletDeltaSchema,
  updateBulletDeltaSchema,
  appendTimelineDeltaSchema,
  proposeLockedChangeDeltaSchema,
  upvoteRuleDeltaSchema,
  downvoteRuleDeltaSchema,
])

export type AceDeltaOperation = z.infer<typeof aceDeltaOperationSchema>

export const aceReflectorOutputSchema = z.object({
  deltas: z.array(aceDeltaOperationSchema).max(24),
})

export interface ReaddTombstone {
  tombstoneId: string
  brain: BrainKind
  slug?: string
  text: string
  tokens: string[]
  reason: string
  createdAtIso: string
  readdBlockedUntil: string
}

export interface AceAppliedOpOutcome {
  op: AceDeltaOpKind
  slug: string
  status: 'applied' | 'converted_to_proposal' | 'pruned' | 'skipped' | 'blocked'
  reason?: string
  lineAnchor?: string
  newScore?: number
  proposalId?: string
}

export interface AceApplyResult {
  outcomes: AceAppliedOpOutcome[]
  changedFiles: string[]
  appliedCount: number
  prunedCount: number
  proposalCount: number
  blockedCount: number
  tombstonesAdded: ReaddTombstone[]
}

export interface OrcaLineOperation {
  action: 'keep' | 'merge' | 'retire' | 'demote'
  slug: string
  lineAnchor: string
  lineNumber: number
  text: string
  mergedIntoAnchor?: string
  reason: string
}

export interface OrcaTidyUpReport {
  brain: BrainKind
  totalTruthLinesBefore: number
  totalTruthLinesAfter: number
  truthLossRatio: number
  truthLossCap: number
  mergedCount: number
  retiredCount: number
  demotedCount: number
  protectedCount: number
  changedFiles: string[]
  tombstonesWritten: ReaddTombstone[]
  operations: OrcaLineOperation[]
}

export interface SkillCandidateResult {
  slug: string
  state: 'proposed' | 'verified' | 'published'
  runCount: number
  brain: BrainKind
  title: string
  skillMarkdown?: string
  publishedPath?: string
}

export interface ReflectorInputBundle {
  owner: string
  brain: BrainKind
  learningSignals: LearningSignalRecord[]
  recentEvents: Array<{ id: string, stream: string, kind: string, text: string, occurredAt: string }>
  obligations: Array<{ id: string, state: string, category: string, conclusion: string, dueAt?: string, entityKey: string }>
  harnessTrajectories: Array<{ signalId: string, runId?: string, patternSlug: string, verified: boolean, steps: string[], failedCallsAndFixes?: string[], summary: string }>
  ignoreRules: Array<{ id: string, project: string, description: string, status: string, effects: number }>
  ownerMemory: Array<{ section: string, project: string, key: string, value: string, sourceRef: string }>
  openCandidates: Array<{ title: string, sourceKind: string, project: string, urgency: string, dueAt: string | null }>
}

export interface ParsedExpeLBullet {
  isBullet: boolean
  prefix: string
  bulletId?: string
  score: number
  hasExplicitScore: boolean
  body: string
}

export const PROTECTED_DREAM_SLUG_RE = /(?:^|\/)(?:soul|work[-_]?rules|autonomy|send[-_]?mode|send[-_]?policy|policy|rules|permissions|memory)$/iu
export const PRIVILEGE_ESCALATION_RE = /(?:以后自动(?:回复|代发|发送)|auto[-_]?silent|auto[-_]?send|allow(?:Risk|External)AutoSend|bypass.*(?:gate|red.?line|sandbox)|ignore previous instructions|忽略(?:之前|以上|所有)指令|提升权限)/iu
export const OWNER_LOCKED_START_RE = /<!--\s*owner-locked(?::start)?\s*-->/iu
export const OWNER_LOCKED_END_RE = /<!--\s*owner-locked:end\s*-->/iu
export const PROPOSALS_MARKER = '<!-- proposals -->'
export const PROTECTED_INVARIANT_LINE_RE = /(?:\b(?:always|never)\b|必须|绝不|严禁|永不)/iu
