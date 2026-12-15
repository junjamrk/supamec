import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { MemoryRouter, RetrieveMemoryResult } from '../../knowledge/memory-router.ts'
import type { BrainKind } from '../../knowledge/trust.ts'
import type { ChatModelPort } from '../../model/aiu-gateway.ts'
import type { SandboxBinaryResolver, SandboxCommandRunner } from '../../runtime/sandbox.ts'

export const EVAL_GATE_MIN_ACCURACY = 0.9
export const EVAL_GATE_MAX_REGRESSIONS = 1 // strictly < 2 regressions allowed
export const EVAL_GATE_MAX_NIGHTLY_EDITS = 50
export const EVAL_GATE_MAX_TRUTH_LOSS_RATIO = 0.25
export const EVAL_GATE_LEXICAL_REVERT_THRESHOLD = 0.75

export const EvalCategorySchema = z.enum([
  'knowledge_update',
  'cross_source',
  'temporal_as_of',
  'single_fact',
  'abstention',
  'attribution',
  'preference',
  'code_anchor',
  'regression_undo',
])

export type EvalCategory = z.infer<typeof EvalCategorySchema>

export const EvalQuestionSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  category: EvalCategorySchema,
  asOfIso: z.string().optional(),
  validAtIso: z.string().optional(),
  caller: z.enum(['owner', 'external']).default('owner'),
  maxSensitivity: z.enum(['normal', 'l4', 'unknown']).default('l4'),
  answerable: z.boolean().default(true),
  goldAnswer: z.string(),
  altAnswers: z.array(z.string()).default([]),
  forbiddenSubstrings: z.array(z.string()).default([]),
  goldCitations: z.array(z.string()).default([]),
  expectedQuoteSubstring: z.string().optional(),
  split: z.enum(['dev', 'heldout']).default('heldout'),
  origin: z.enum(['auto_drafted', 'user_hard', 'morning_undo_regression']).default('auto_drafted'),
})

export type EvalQuestion = z.infer<typeof EvalQuestionSchema>

export const EvalSuiteFileSchema = z.object({
  version: z.literal(1).default(1),
  questions: z.array(EvalQuestionSchema),
})

export interface SingleQuestionEvalResult {
  questionId: string
  category: EvalCategory
  split: 'dev' | 'heldout'
  passed: boolean
  answerCorrect: boolean
  citationVerified: boolean
  quoteVerified: boolean
  abstained: boolean
  answer: string
  citations: string[]
  resolvedSourceRefs: string[]
  failureReason?: string
}

export interface SystemEvalReport {
  system: 'no_memory' | 'raw_grep' | 'memory_v3'
  totalQuestions: number
  passedCount: number
  citedAccuracy: number
  heldoutAccuracy: number
  quoteVerifyRate: number
  byCategory: Record<string, { passed: number, total: number, rate: number }>
  results: SingleQuestionEvalResult[]
}

export interface ComparativeEvalSummary {
  noMemory: SystemEvalReport
  rawGrep: SystemEvalReport
  memoryV3: SystemEvalReport
  beatsNoMemory: boolean
  beatsRawGrep: boolean
  meets90PercentGate: boolean
}

export interface McNemarSummary {
  bothPass: number
  bothFail: number
  /** `pass -> fail` (regressions) */
  passToFail: number
  /** `fail -> pass` (improvements) */
  failToPass: number
  chiSquareCorrected: number
  significantRegression: boolean
}

export interface RevertedBypassMatch {
  candidateSnippet: string
  revertedSnippet: string
  source: string
  jaccard: number
  bm25Overlap: number
  score: number
}

export interface OwnerVerifiedClaimContradiction {
  claimId: string
  subjectId: string
  predicate: string
  ownerVerifiedValue: string
  conflictingSnippet: string
  sourcePath: string
  reason: string
}

export interface ShadowReplayGateResult {
  passed: boolean
  shouldRollback: boolean
  samplesChecked: number
  beforeAccuracy: number
  afterAccuracy: number
  regressions: string[]
  contradictions: OwnerVerifiedClaimContradiction[]
  l4Leaks: string[]
  revertedBypasses: RevertedBypassMatch[]
  reason: string
}

export interface NightlyDreamGateV3Input {
  beforeReport?: SystemEvalReport
  afterReport?: SystemEvalReport
  workBrainDir: string
  editsCount?: number
  truthLossRatio?: number
  candidateDiffText?: string
  regressionDir?: string
  tombstoneFilePath?: string
  brain?: BrainKind
  nowIso?: string
  lexicalThreshold?: number
  db?: DatabaseSync
  owner?: string
  changedFilesContent?: ReadonlyArray<{ relPath: string, content: string }>
  authorizedClaimCorrections?: ReadonlySet<string>
}

export interface NightlyDreamGateVerdict {
  passed: boolean
  shouldRollback: boolean
  beforeAccuracy: number
  afterAccuracy: number
  regressions: string[]
  improvements: string[]
  mcnemar: McNemarSummary
  editsCount: number
  truthLossRatio: number
  l4Leaks: string[]
  revertedBypasses: RevertedBypassMatch[]
  claimContradictions: OwnerVerifiedClaimContradiction[]
  quoteVerifyFailures: string[]
  reason: string
}

export interface MemoryV3EvalHarnessOptions {
  router: MemoryRouter
  judgePort?: ChatModelPort
  answerSynthesizer?: (q: EvalQuestion, retrieval: RetrieveMemoryResult) => Promise<{
    answer: string
    abstained: boolean
    citations: string[]
  }> | {
    answer: string
    abstained: boolean
    citations: string[]
  }
}

export interface SkillShadowSandboxOptions {
  workDir: string
  slug: string
  command?: string
  args?: string[]
  timeoutMs?: number
  commandRunner?: SandboxCommandRunner
  binaryResolver?: SandboxBinaryResolver
  platform?: NodeJS.Platform
}

export interface SkillShadowSandboxResult {
  passed: boolean
  tier: 'seatbelt_ro'
  sandboxBackend?: string
  exitCode: number
  attemptedWrite: boolean
  scoreRegression: boolean
  reason: string
}

export interface SkillCandidateReplayEpisode {
  episodeId: string
  passed: boolean
  verdictViolations?: number
  latencyMs: number
  goal?: string
  steps?: readonly string[]
  toolsUsed?: readonly string[]
  citations?: readonly string[]
  failedCallsAndFixes?: ReadonlyArray<{ tool?: string; error?: string; fix?: string }>
  scopeKey?: string | null
  patternSlug?: string
}

export interface SkillCandidateReplayGateInput {
  db?: DatabaseSync
  owner: string
  slug: string
  skillMarkdown?: string
  brain?: BrainKind
  modelPort?: ChatModelPort
  sampleLimit?: number
  baselineEpisodes?: readonly SkillCandidateReplayEpisode[]
  candidateEpisodes?: readonly SkillCandidateReplayEpisode[]
  runEpisode?: (mode: 'baseline' | 'candidate', episode: SkillCandidateReplayEpisode) => Promise<SkillCandidateReplayEpisode> | SkillCandidateReplayEpisode
  sandbox?: SkillShadowSandboxOptions
  nowMs?: number
}

export interface SkillCandidateReplayGateResult {
  passed: boolean
  episodesChecked: number
  baselinePassRate: number
  candidatePassRate: number
  candidateVerdictViolationCount: number
  baselineAvgLatencyMs: number
  candidateAvgLatencyMs: number
  sandboxResult?: SkillShadowSandboxResult
  reason: string
}

export const LlmJudgeSchema = z.object({
  correct: z.boolean(),
  reason: z.string(),
})
