import { z } from 'zod'
import { defineRoute } from '../contract.ts'
import { provenanceSchema } from '../context.ts'
import {
  apiDreamTriggerKindSchema,
  apiSensitivitySchema,
  memoryClaimPostRequest,
  memoryDreamDiffResponse,
  memoryDreamRequest,
  memoryDreamRevertRequest,
  memoryDreamRevertResponse,
  memoryMorningBriefSchema,
  memoryPagePutRequest,
  memoryPauseRequest,
  memoryPauseResponse,
} from '../schemas.ts'

export const brainKindSchema = z.enum(['private', 'work'])
export const trustTagSchema = z.enum(['owner_verified', 'agent_dreamed', 'third_party_untrusted', 'repo_declared'])
export const memorySectionSchema = z.enum(['user', 'soul', 'memory', 'fact'])
export const dreamStatusSchema = z.enum(['running', 'committed', 'auto_reverted', 'manual_reverted', 'failed'])

export const memoryRecordSchema = z.object({
  id: z.string(),
  owner: z.string(),
  section: memorySectionSchema,
  project: z.string(),
  key: z.string(),
  value: z.string(),
  revision: z.number().int(),
  status: z.enum(['active', 'reverted']),
  sourceRef: z.string(),
  updatedAt: z.number(),
  brain: brainKindSchema.optional(),
  sensitivity: apiSensitivitySchema.optional(),
})

/** A memory change awaiting the owner's decision. */
export const reviewLearningSchema = z.object({
  id: z.string(),
  owner: z.string(),
  section: memorySectionSchema,
  project: z.string(),
  key: z.string(),
  proposedValue: z.string(),
  reason: z.string(),
  sourceRef: z.string(),
  origin: z.enum(['owner_local', 'im_inferred', 'agent_inferred', 'system_observation']),
  status: z.enum(['pending', 'accepted', 'note_only', 'dismissed']),
  createdAt: z.number(),
  decidedAt: z.number().nullable(),
})

const claimProvenance = z.object({
  previousValue: z.string(),
  supersededAt: z.string(),
  replacedByValue: z.string(),
  supersededClaimId: z.string().nullable().optional(),
  replacingClaimId: z.string().nullable().optional(),
  footnote: z.string(),
})

/** A bitemporal fact about a subject in one brain. Timestamps are ISO strings. */
export const kbClaimSchema = z.object({
  claimId: z.string(),
  owner: z.string(),
  brain: brainKindSchema,
  subjectId: z.string(),
  predicate: z.string(),
  qualifier: z.string(),
  value: z.unknown(),
  valueJson: z.string(),
  cardinality: z.enum(['single', 'multi']),
  decayTier: z.enum(['event_1w', 'commitment_3m', 'durable_1y', 'evergreen']),
  trustTag: trustTagSchema,
  sensitivity: apiSensitivitySchema,
  status: z.enum(['active', 'contested', 'superseded', 'retracted', 'expired']),
  supersedesId: z.string().nullable(),
  tValidFrom: z.string(),
  tValidTo: z.string().nullable(),
  tRecordedAt: z.string(),
  tExpiredAt: z.string().nullable(),
  sourceRef: z.string(),
  sourceQuote: z.string().nullable(),
  confidence: z.number(),
  upvoteCount: z.number().int(),
  reinforcementCount: z.number().int(),
  holderId: z.string().nullable(),
  lastUpvotedAt: z.string().nullable(),
  readdBlockedUntil: z.string().nullable(),
  provenance: claimProvenance.optional(),
})

export const kbPageSchema = z.object({
  slug: z.string(),
  title: z.string(),
  brain: brainKindSchema,
  trustTag: trustTagSchema,
  sensitivity: apiSensitivitySchema,
  sourceRef: z.string(),
  updatedAt: z.number(),
  frontmatter: z.record(z.string()),
  compiledTruth: z.string(),
  timeline: z.string(),
  wikilinks: z.array(z.string()),
})

export const dreamRunSchema = z.object({
  dreamId: z.string(),
  owner: z.string(),
  triggerKind: apiDreamTriggerKindSchema,
  layer: z.string().nullable().optional(),
  branchName: z.string(),
  baseSha: z.string(),
  headSha: z.string().nullable(),
  worktreePath: z.string(),
  status: dreamStatusSchema,
  pagesUpdated: z.number().int(),
  diffSummary: z.string(),
  filesChanged: z.array(z.string()),
  evalScoreBefore: z.number().nullable(),
  evalScoreAfter: z.number().nullable(),
  regressionSamplePath: z.string().nullable(),
  createdAt: z.number(),
  revertedAt: z.number().nullable(),
})

const claimHit = z.object({
  claim: kbClaimSchema,
  score: z.number(),
  supersededProvenance: z.object({
    previousClaimId: z.string(),
    oldValue: z.string(),
    newValue: z.string(),
    changedAt: z.string(),
    previousSourceRef: z.string().optional(),
  }).optional(),
})

const anchorStatus = z.enum(['verified', 'drifted', 'healed', 'stale'])
const codeAnchor = z.object({
  anchorId: z.string(),
  owner: z.string(),
  brain: brainKindSchema,
  repo: z.string(),
  commitSha: z.string(),
  filePath: z.string(),
  symbolId: z.string().nullable(),
  lineStart: z.number().int(),
  lineEnd: z.number().int(),
  bodyHash: z.string(),
  discourseRef: z.string(),
  speakerId: z.string().nullable(),
  discourseTs: z.string(),
  quote: z.string(),
  decisionState: z.enum(['proposed', 'agreed', 'implementing', 'implemented', 'superseded', 'reverted']),
  verifyStatus: anchorStatus,
  lastVerifiedAt: z.string(),
})
const lineRange = z.object({ startLine: z.number().int(), endLine: z.number().int() })

const memorySearchResponse = z.object({
  query: z.string(),
  caller: z.enum(['owner', 'external']),
  maxSensitivity: apiSensitivitySchema,
  brainsQueried: z.array(brainKindSchema),
  matchedPeople: z.array(z.object({
    openId: z.string().describe('Stable local page key.'),
    personId: z.string(),
    canonicalName: z.string(),
    aliases: z.array(z.string()),
    vipWeight: z.number(),
    identities: z.array(z.object({
      owner: z.string(),
      accountId: z.string(),
      network: z.string(),
      externalId: z.string(),
      personId: z.string(),
      verifiedSource: z.enum(['api_exact', 'owner_confirmed', 'exact_key']),
    })),
    records: z.array(z.object({
      aliasId: z.string(),
      owner: z.string(),
      openId: z.string(),
      canonicalName: z.string(),
      alias: z.string(),
      sourceRef: z.string(),
      confidence: z.number(),
      updatedAt: z.number(),
    })),
    pageSlug: z.string(),
    page: kbPageSchema.nullable(),
  })),
  sections: z.array(z.object({
    brain: brainKindSchema,
    slug: z.string(),
    title: z.string(),
    sectionTitle: z.string(),
    sectionContent: z.string(),
    sourceRef: z.string(),
    trustTag: trustTagSchema,
    sensitivity: apiSensitivitySchema,
    updatedAt: z.number(),
    updatedAtIso: z.string(),
    score: z.number(),
    stages: z.array(z.enum([
      'entity_anchor', 'page_index', 'cjk_fts', 'sparse_sketch', 'wikilink_1hop', 'wikilink_ppr', 'query_expansion', 'nl_rerank', 'weknora',
    ])),
    wikilinks: z.array(z.string()),
  })),
  claims: z.array(claimHit),
  anchors: z.array(z.object({
    anchor: codeAnchor,
    verification: z.object({
      anchor: z.object({
        anchorId: z.string(),
        owner: z.string(),
        brain: brainKindSchema,
        pageSlug: z.string(),
        codeAnchor: z.string().nullable(),
        lineHash: z.string().nullable(),
        discourseRef: z.string().nullable(),
        status: anchorStatus,
        lastCheckedAt: z.number(),
      }),
      v2Anchor: codeAnchor.optional(),
      status: anchorStatus,
      reason: z.string(),
      previousRange: lineRange.optional(),
      healedRange: lineRange.optional(),
      healedFilePath: z.string().optional(),
    }).optional(),
    score: z.number(),
  })),
  conflicts: z.array(z.object({
    brain: brainKindSchema,
    subjectId: z.string(),
    predicate: z.string(),
    qualifier: z.string().optional(),
    claims: z.array(claimHit),
  })),
  expandedQueries: z.array(z.string()).optional(),
  pprTimingMs: z.number().optional(),
  gear4Triggered: z.boolean().optional(),
  abstention: z.object({
    abstain: z.boolean(),
    reason: z.enum(['none', 'no_verified_evidence', 'revoked_or_superseded', 'unresolved_conflict']),
    hint: z.string().optional(),
  }),
})

export const memoryWriteAppliedSchema = z.object({ applied: z.literal(true), record: memoryRecordSchema })
export const memoryWriteQueuedSchema = z.object({ applied: z.literal(false), proposal: reviewLearningSchema })

export const claimReconcileResultSchema = z.object({
  action: z.enum(['ADD', 'SUPERSEDE', 'REINFORCE', 'END', 'CONTEST', 'NOOP']),
  claim: kbClaimSchema.nullable(),
  supersededIds: z.array(z.string()),
  contestedIds: z.array(z.string()),
  cascadedClosedIds: z.array(z.string()),
  reason: z.string(),
  provenance: claimProvenance.optional(),
})
export const claimRetractionSchema = z.object({ claim: kbClaimSchema })

const memoryWriteRequest = z.object({
  section: memorySectionSchema,
  project: z.string().trim().min(1).max(120).optional(),
  key: z.string().trim().min(1).max(120),
  value: z.string().trim().min(1).max(2000),
  reason: z.string().trim().max(300).optional(),
  sourceRef: z.string().trim().max(256).optional(),
  provenance: provenanceSchema.optional(),
}).strict()

const pageParams = z.object({
  brain: brainKindSchema,
  slug: z.string().describe('Page slug. Percent-encode `/` in nested slugs.'),
})

const dreamKeepResponse = z.object({ dream_id: z.string(), decision: z.literal('keep'), status: dreamStatusSchema })
const dreamRevertResponse = memoryDreamRevertResponse.extend({ dream_run: dreamRunSchema }).strip()

export const listMemory = defineRoute({
  method: 'GET', path: '/api/memory', summary: 'Memory entries. Non-owner callers never see L4 or private-brain entries.',
  query: z.object({
    section: memorySectionSchema.optional(),
    project: z.string().optional(),
    all: z.enum(['1']).optional().describe('`1` includes reverted entries.'),
  }),
  response: z.object({ items: z.array(memoryRecordSchema) }),
})

export const writeMemory = defineRoute({
  method: 'POST', path: '/api/memory', summary: 'Writes a memory entry, or files it for review when the provenance is not the owner.',
  body: memoryWriteRequest,
  response: z.discriminatedUnion('applied', [memoryWriteAppliedSchema, memoryWriteQueuedSchema]),
})

export const undoMemory = defineRoute({
  method: 'POST', path: '/api/memory/{memoryId}/undo', summary: 'Reverts a memory entry to its previous revision.',
  response: z.object({ record: memoryRecordSchema }),
})

export const searchMemory = defineRoute({
  method: 'GET', path: '/api/memory/search', summary: 'Retrieves pages, claims and code anchors relevant to a query.',
  query: z.object({
    q: z.string().optional(),
    query: z.string().optional().describe('Alias of `q`.'),
    limit: z.coerce.number().int().min(1).max(50).optional(),
    brain: brainKindSchema.optional(),
  }),
  response: memorySearchResponse,
})

export const listMemoryClaims = defineRoute({
  method: 'GET', path: '/api/memory/claims', summary: 'Up to 100 active claims the caller may read.',
  query: z.object({ brain: brainKindSchema.optional() }),
  response: z.object({ items: z.array(kbClaimSchema.extend({ effectiveRankWeight: z.number() })) }),
})

export const reconcileMemoryClaim = defineRoute({
  method: 'POST', path: '/api/memory/claims', summary: 'Reconciles a claim into the KB, or retracts one with `action: "retract"`.',
  body: memoryClaimPostRequest,
  response: z.union([claimReconcileResultSchema, claimRetractionSchema]),
})

export const getMemoryPage = defineRoute({
  method: 'GET', path: '/api/memory/pages/{brain}/{slug}', summary: 'A KB page.',
  params: pageParams,
  response: z.object({ page: kbPageSchema }),
})

export const putMemoryPage = defineRoute({
  method: 'PUT', path: '/api/memory/pages/{brain}/{slug}', summary: 'Creates or updates a KB page and commits it.',
  params: pageParams,
  body: memoryPagePutRequest,
  response: z.object({
    page: z.object({
      brain: brainKindSchema,
      slug: z.string(),
      filePath: z.string(),
      relativePath: z.string(),
      commitSha: z.string(),
      compiledTruth: z.string(),
      timeline: z.string(),
      wikilinks: z.array(z.string()),
      trustTag: trustTagSchema,
      sensitivity: apiSensitivitySchema,
    }),
  }),
})

export const deleteMemoryPage = defineRoute({
  method: 'DELETE', path: '/api/memory/pages/{brain}/{slug}', summary: 'Deletes a KB page and commits the removal.',
  params: pageParams,
  response: z.object({ deleted: z.literal(true), brain: brainKindSchema, slug: z.string() }),
})

export const getMemoryStatus = defineRoute({
  method: 'GET', path: '/api/memory/status', summary: 'Pause state, the 20 latest dream runs and the morning brief.',
  response: memoryPauseResponse.extend({
    dream_runs: z.array(dreamRunSchema),
    latest_dream: dreamRunSchema.nullable(),
    morning_brief: memoryMorningBriefSchema.nullable(),
  }).strip(),
})

export const setMemoryPaused = defineRoute({
  method: 'POST', path: '/api/memory/pause', summary: 'Pauses or resumes memory consolidation.',
  body: memoryPauseRequest,
  response: memoryPauseResponse,
})

export const runDream = defineRoute({
  method: 'POST', path: '/api/memory/dream', summary: 'Runs a dream consolidation now.',
  body: memoryDreamRequest,
  response: z.object({
    dream_run: dreamRunSchema.nullable(),
    skipped: z.boolean(),
    reason: z.enum(['memory_paused', 'no_changes', 'not_idle_or_charging', 'device_not_ready', 'min_interval_not_elapsed']).optional(),
    brief_line: z.string().optional(),
  }),
})

export const getDreamDiff = defineRoute({
  method: 'GET', path: '/api/memory/dream/{dreamId}/diff', summary: 'The git diff a dream run committed.',
  response: memoryDreamDiffResponse,
})

export const keepDream = defineRoute({
  method: 'POST', path: '/api/memory/dream/{dreamId}/keep', summary: 'Records that the owner keeps a dream run.',
  response: dreamKeepResponse,
})

export const revertDream = defineRoute({
  method: 'POST', path: '/api/memory/dream/{dreamId}/revert', summary: 'Reverts the commit of a dream run.',
  body: memoryDreamRevertRequest,
  response: dreamRevertResponse,
})

export const getKbDreamDiff = defineRoute({
  method: 'GET', path: '/api/kb/dream/{dreamId}/diff', summary: 'The git diff a dream run committed.',
  response: memoryDreamDiffResponse,
})

export const keepKbDream = defineRoute({
  method: 'POST', path: '/api/kb/dream/{dreamId}/keep', summary: 'Records that the owner keeps a dream run.',
  response: dreamKeepResponse,
})

export const revertKbDream = defineRoute({
  method: 'POST', path: '/api/kb/dream/{dreamId}/revert', summary: 'Reverts the commit of a dream run.',
  body: memoryDreamRevertRequest,
  response: dreamRevertResponse,
})
