import type { BrainFocus } from '../scope.ts'
import type { Obligation } from '../../domain.ts'
import type { ChatModelPort } from '../../ports.ts'
import type { Store } from '../../storage/store.ts'
import type { KbAnchorV2Record, VerifyAnchorResult } from '../anchors.ts'
import type { ClaimStatus, ClaimsStore, KbClaimRecord } from '../claims-store.ts'
import type { BrainCallerKind, DualBrainKB, DualBrainOptions } from '../dual-brain.ts'
import type { IndexedPersonEntry, PeopleDirectory } from '../../pack-ports.ts'
import type { BrainKind, SensitivityLevel, TrustTag } from '../trust.ts'
import type { WeKnoraSidecarPlugin } from '../weknora-plugin.ts'
import type { ScopedVectors } from './scoped-vectors.ts'

export type RetrievalStage =
  | 'entity_anchor'
  | 'page_index'
  | 'cjk_fts'
  | 'sparse_sketch'
  | 'wikilink_1hop'
  | 'wikilink_ppr'
  | 'query_expansion'
  | 'nl_rerank'
  | 'weknora'

export interface PageCandidateAcc {
  brain: BrainKind
  slug: string
  title: string
  sectionTitle: string
  sectionContent: string
  sourceRef: string
  trustTag: TrustTag
  sensitivity: SensitivityLevel
  updatedAt: number
  wikilinks: string[]
  rrfScore: number
  compiled?: boolean
  backlinks?: number
  bestSectionScore: number
  stages: Set<RetrievalStage>
}

export interface SourcesInspectResult {
  dirPath: string
  included: string[]
  excluded: Array<{ path: string, reason: string }>
  unsupported: Array<{ path: string, reason: string }>
  estimatedPages: number
  detectedSecrets: Array<{ path: string, reason: string }>
}

export interface SupersededProvenance {
  previousClaimId: string
  oldValue: string
  newValue: string
  changedAt: string
  previousSourceRef?: string
}

export interface RetrievedClaimHit {
  claim: KbClaimRecord
  score: number
  supersededProvenance?: SupersededProvenance
}

export interface MemoryConflictGroup {
  brain: BrainKind
  subjectId: string
  predicate: string
  qualifier?: string
  claims: RetrievedClaimHit[]
}

export interface NLEmbeddingRerankCandidate {
  brain: BrainKind
  slug: string
  title: string
  sectionContent: string
  baseScore: number
}

export interface NLEmbeddingReranker {
  readonly name?: string
  isAvailable(): boolean
  expandSynonyms?(
    query: string,
    opts?: { maxTerms?: number, timeoutMs?: number },
  ): Promise<string[]> | string[]
  rerank?(
    query: string,
    candidates: readonly NLEmbeddingRerankCandidate[],
    opts?: { timeoutMs?: number },
  ): Promise<ReadonlyMap<string, number> | Record<string, number>> | ReadonlyMap<string, number> | Record<string, number>
}

export interface CsrPprBrainStats {
  brain: BrainKind
  rebuilds: number
  queries: number
  lastPprMs: number
  lastRebuildMs: number
}

export interface MemoryRouterOptions {
  people?: PeopleDirectory
  store: Store
  dualBrain?: DualBrainKB
  dualBrainOptions?: DualBrainOptions
  scopedVectors?: ScopedVectors
  weknora?: WeKnoraSidecarPlugin
  triageModel?: ChatModelPort & { firstParty?: boolean }
  nlEmbeddingReranker?: NLEmbeddingReranker
  enableMacOsNlEmbedding?: boolean
  confidenceThreshold?: number
  minConfidence?: number
  nowMs?: () => number
}

export interface RetrieveMemoryInput {
  focus?: BrainFocus
  /** Only an explicit owner request may expand a query with the thinking model. */
  ownerQuerySession?: string
  owner: string
  accountId?: string
  query: string
  caller?: BrainCallerKind
  maxSensitivity?: SensitivityLevel
  brains?: readonly BrainKind[]
  appliesTo?: readonly string[]
  includeTrustTags?: readonly TrustTag[]
  claimStatus?: ClaimStatus | 'open' | 'all'
  mode?: 'fast' | 'deep'
  fastPath?: boolean
  disableQueryExpansion?: boolean
  confidenceThreshold?: number
  minConfidence?: number
  triageModel?: ChatModelPort & { firstParty?: boolean }
  limit?: number
  workspaceRoot?: string
  asOfIso?: string
  validAtIso?: string
}

export interface RetrievedSectionHit {
  brain: BrainKind
  slug: string
  title: string
  sectionTitle: string
  sectionContent: string
  sourceRef: string
  trustTag: TrustTag
  sensitivity: SensitivityLevel
  updatedAt: number
  updatedAtIso: string
  score: number
  stages: RetrievalStage[]
  wikilinks: string[]
}

export interface RetrievedAnchorHit {
  anchor: KbAnchorV2Record
  verification?: VerifyAnchorResult
  score: number
}

export interface RetrieveMemoryResult {
  query: string
  caller: BrainCallerKind
  maxSensitivity: SensitivityLevel
  brainsQueried: BrainKind[]
  matchedPeople: IndexedPersonEntry[]
  sections: RetrievedSectionHit[]
  claims: RetrievedClaimHit[]
  anchors: RetrievedAnchorHit[]
  conflicts: MemoryConflictGroup[]
  expandedQueries?: string[]
  pprTimingMs?: number
}

export interface AssemblePromptContextInput {
  focus?: BrainFocus
  ownerQuerySession?: string
  owner: string
  query: string
  caller?: BrainCallerKind
  maxSensitivity?: SensitivityLevel
  brains?: readonly BrainKind[]
  appliesTo?: readonly string[]
  includeTrustTags?: readonly TrustTag[]
  mode?: 'fast' | 'deep'
  fastPath?: boolean
  disableQueryExpansion?: boolean
  limit?: number
  maxTokens?: number
  workspaceRoot?: string
  nowIso?: string
  sourceLastSyncedAt?: Record<string, string | number>
}

export interface SlotBudgetBreakdown {
  totalBudgetTokens: number
  allocated: { core: number, claims: number, sections: number, anchors: number }
  used: { core: number, claims: number, sections: number, anchors: number }
  totalUsedTokens: number
}

export interface AssembledPromptContext {
  promptText: string
  dateFrame: string
  brainsQueried: BrainKind[]
  obligations: {
    pendingMe: Obligation[]
    waitingOther: Obligation[]
  }
  warnings: string[]
  conflicts: MemoryConflictGroup[]
  budget: SlotBudgetBreakdown
  retrieval: RetrieveMemoryResult
}

export type ClaimsStoreHandle = ClaimsStore
