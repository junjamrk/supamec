import type { PerceptionVocabulary } from '../pack-ports.ts'
import { readSharedMatter, type AuthorizeSharedMatter } from './shared-matter.ts'
import { MeetingReschedules } from './meeting-reschedule.ts'
import { PerceptionPipeline, type IngestOptions, type IngestResult } from './pipeline.ts'
export type { IngestResult } from './pipeline.ts'
import type { ClaimsStore } from '../knowledge/claims-store.ts'
import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  AgentSituationContext,
  FeedbackSignal,
  PerceptionEvent,
  ProactiveProposal,
  PullContextQuery,
  RegisteredActor,
  StreamRoster,
  StructuredModelPort,
} from './types.ts'
import { migrate } from '../storage/migrate.ts'
import { MIGRATIONS } from '../storage/migrations/index.ts'
import { type ConceptGroup, SearchFtsIndex } from './indexing/cjk-fts.ts'
import { IdentityMatcher } from './indexing/identity-matcher.ts'
import { PresenceSynthesizer } from './ingest/presence-synthesizer.ts'
import { StreamDisentangler } from './ingest/disentangler.ts'
import { CrossSourceResolver } from './ingest/artifact-resolver.ts'
import { SituationGraph } from './graph/situation-graph.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { AudienceTaintAssembler } from './proactivity/context-assembler.ts'

export interface PerceptionEngineOptions {
  authorizeSharedMatter?: AuthorizeSharedMatter
  attentionEngine?: AttentionEngine
  vocabulary?: PerceptionVocabulary
  loopLedger?: UnifiedLoopLedger
  claimsStore?: ClaimsStore
  /** Additional bilingual synonyms. A matching conceptId replaces that built-in group. */
  conceptGroups?: readonly ConceptGroup[]
  /**
   * Optional pre-opened SQLite database handle (shared host DB).
   * When provided, `dbPath` is ignored, WAL pragmas are skipped, and `close()` leaves `db` open.
   */
  db?: DatabaseSync
  /** SQLite file path or `':memory:'` (defaults to `':memory:'` when `db` is omitted). */
  dbPath?: string
  /** Default owner identifier (defaults to `'owner'`). */
  defaultOwner?: string
  /** Optional pluggable Tier-B StructuredModelPort for gray-zone DLA+SC & artifact judging. */
  model?: StructuredModelPort
  /** Bounded LRU capacity for in-flight raw chat cache (`rawChatById`). Defaults to `2_000`. */
  maxRawChatCacheSize?: number
}

export class PerceptionEngine {
  readonly db: DatabaseSync
  readonly defaultOwner: string
  readonly fts: SearchFtsIndex
  readonly identity: IdentityMatcher
  readonly presence: PresenceSynthesizer
  readonly disentangler: StreamDisentangler
  readonly resolver: CrossSourceResolver
  readonly graph: SituationGraph
  readonly attention: AttentionEngine
  readonly assembler: AudienceTaintAssembler
  readonly pipeline: PerceptionPipeline
  private readonly ownsDb: boolean
  private readonly authorizeSharedMatter?: AuthorizeSharedMatter
  private closed = false

  constructor(opts: PerceptionEngineOptions = {}) {
    if (opts.db) {
      this.db = opts.db
      this.ownsDb = false
    } else {
      const dbPath = opts.dbPath ?? ':memory:'
      if (dbPath !== ':memory:') {
        mkdirSync(dirname(dbPath), { recursive: true })
      }
      this.db = new DatabaseSync(dbPath)
      this.ownsDb = true
      try {
        migrate(this.db, MIGRATIONS)
      } catch (error) {
        this.db.close()
        throw error
      }
    }
    this.defaultOwner = opts.defaultOwner ?? 'owner'
    this.authorizeSharedMatter = opts.authorizeSharedMatter
    this.fts = new SearchFtsIndex(this.db, opts.conceptGroups, opts.vocabulary)
    this.identity = new IdentityMatcher(this.db, this.defaultOwner)
    this.presence = new PresenceSynthesizer(this.db, opts.vocabulary?.imAppPatterns)
    this.disentangler = new StreamDisentangler(this.identity, this.fts.conceptGroups, this.fts.identifierPatterns)
    this.resolver = new CrossSourceResolver(this.db, this.fts, this.identity)
    this.graph = new SituationGraph({
      claimsStore: opts.claimsStore,
      loops: (opts.loopLedger ?? new UnifiedLoopLedger(this.db)).situations,
      db: this.db,
      fts: this.fts,
      identity: this.identity,
      resolver: this.resolver,
    })
    this.attention = opts.attentionEngine ?? new AttentionEngine(this.db)
    this.assembler = new AudienceTaintAssembler(this.db, this.graph)
    this.pipeline = new PerceptionPipeline(this, opts.model, opts.maxRawChatCacheSize)
  }

  sharedBusinessMatter(leftLoopId: string, rightLoopId: string) {
    return readSharedMatter(this.db, this.defaultOwner, this.authorizeSharedMatter,
      this.graph.loops.getById(leftLoopId), this.graph.loops.getById(rightLoopId))
  }

  /** Owner-only host API. Nothing from the other conversation enters either draft. */
  meetingReschedules() {
    return new MeetingReschedules(this.db, this.defaultOwner, this.graph.loops, this.authorizeSharedMatter)
  }

  setModelPort(model: StructuredModelPort | undefined): void {
    this.pipeline.setModelPort(model)
  }

  registerActor(actor: RegisteredActor, owner = this.defaultOwner, nowMs = Date.now()): void {
    this.identity.registerActor(owner, actor, nowMs)
  }

  registerStreamRoster(roster: StreamRoster, owner = this.defaultOwner, nowMs = Date.now()): void {
    this.identity.registerStreamRoster(owner, roster, nowMs)
  }

  getRawChatCacheSize(): number { return this.pipeline.getRawChatCacheSize() }

  onProactiveProposal(listener: (proposal: ProactiveProposal) => void): () => void {
    return this.attention.onProposal(listener)
  }

  ingest(event: PerceptionEvent, options?: IngestOptions): Promise<IngestResult> {
    return this.pipeline.ingest(event, options)
  }

  ingestBatch(events: readonly PerceptionEvent[], options?: { flushAtEnd?: boolean }): Promise<IngestResult> {
    return this.pipeline.ingestBatch(events, options)
  }

  flushWarmMicroBatch(owner?: string, options?: Pick<IngestOptions, 'runSyncCommit' | 'afterSyncCommit'>): Promise<IngestResult> {
    return this.pipeline.flushWarmMicroBatch(owner, options)
  }

  /**
   * Northbound Pull API: assembles audience-taint-checked, nonce-fenced context for an upper Agent in <10ms.
   */
  pullContext(query: PullContextQuery): AgentSituationContext {
    const { workflowState } = this.presence.getCurrentState(query.owner)
    return this.assembler.assemble(query, workflowState)
  }

  /**
   * Northbound Push Inspection: lists active (non-cancelled, non-dismissed) proactive proposals.
   */
  drainProposals(owner = this.defaultOwner, opts: { includeAllStatuses?: boolean } = {}): ProactiveProposal[] {
    return this.attention.listProposals(owner, {
      statuses: opts.includeAllStatuses ? undefined : ['active'],
    })
  }

  /**
   * Northbound Feedback Loop: processes implicit/explicit user reactions to self-calibrate proactivity & graph links.
   */
  recordFeedback(signal: FeedbackSignal & { category?: string; senderId?: string; appContext?: string }): void {
    const now = signal.timestampMs ?? Date.now()
    switch (signal.kind) {
      case 'unlink_edge':
        this.graph.unlinkNodes(signal.owner, signal.nodeA, signal.nodeB, now)
        return
      case 'pin_edge':
        this.graph.pinEdge(signal.owner, signal.nodeA, signal.nodeB)
        return
      case 'retract_claim':
        this.graph.claims.retractClaim(signal.owner, signal.claimId, signal.blockDays ?? 30, now)
        return
      case 'proposal_accepted':
      case 'proposal_edited':
      case 'proposal_fast_dismissed':
      case 'proposal_unattended_expired':
        this.attention.recordProposalFeedback({
          owner: signal.owner,
          proposalId: signal.proposalId,
          outcome: signal.kind,
          category: signal.category, senderId: signal.senderId, appContext: signal.appContext,
          dwellMs: signal.dwellMs,
          editDistanceRatio: signal.editDistanceRatio,
          nowMs: now,
        })
        return
    }
  }

  runColdCompaction(owner = this.defaultOwner, nowMs = Date.now()): {
    collapsedSituations: number
    purgedAnchors: number
  } {
    return this.graph.runColdCompaction(owner, nowMs)
  }

  close(): void {
    if (!this.closed) {
      this.closed = true
      this.pipeline.close()
      if (this.ownsDb) {
        this.db.close()
      }
    }
  }
}
