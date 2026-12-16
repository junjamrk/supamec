import type { PerceptionVocabulary } from '../pack-ports.ts'
import { readSharedMatter, type AuthorizeSharedMatter } from './shared-matter.ts'
import { MeetingReschedules } from './meeting-reschedule.ts'
import { PerceptionPipeline, type IngestOptions, type IngestResult } from './pipeline.ts'
export type { IngestResult } from './pipeline.ts'
import { ClaimsStore } from '../knowledge/claims-store.ts'
import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  AgentSituationContext,
  FeedbackSignal,
  PerceptionEvent,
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
import { AudienceTaintAssembler } from './proactivity/context-assembler.ts'
import { consolidateClues, type ConsolidationReport } from './clues/consolidation.ts'
import { ClueView } from './clues/view.ts'

export interface PerceptionEngineOptions {
  authorizeSharedMatter?: AuthorizeSharedMatter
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
  readonly clues: ClueView
  readonly graph: SituationGraph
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
    this.clues = new ClueView(this.db, this.resolver.clues.index)
    this.graph = new SituationGraph({
      // Standalone engines own their database, so they own its claims store too.
      claimsStore: opts.claimsStore ?? ClaimsStore.open(this.db),
      loops: (opts.loopLedger ?? new UnifiedLoopLedger(this.db)).situations,
      db: this.db,
      fts: this.fts,
      identity: this.identity,
      resolver: this.resolver,
    })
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

  ingest(event: PerceptionEvent, options?: IngestOptions): Promise<IngestResult> {
    return this.pipeline.ingest(event, options)
  }

  ingestBatch(events: readonly PerceptionEvent[], options?: { flushAtEnd?: boolean }): Promise<IngestResult> {
    return this.pipeline.ingestBatch(events, options)
  }

  flushWarmMicroBatch(owner?: string, options?: Pick<IngestOptions, 'runSyncCommit' | 'afterSyncCommit'> & { nowMs?: number }): Promise<IngestResult> {
    return this.pipeline.flushWarmMicroBatch(owner, options)
  }

  /**
   * Northbound Pull API: assembles audience-taint-checked, nonce-fenced context for an upper Agent in <10ms.
   */
  pullContext(query: PullContextQuery): AgentSituationContext {
    const { workflowState } = this.presence.getCurrentState(query.owner)
    return this.assembler.assemble(query, workflowState)
  }

  /** Owner corrections to the situation graph: unlink or pin an edge, retract a claim. */
  recordFeedback(signal: FeedbackSignal): void {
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
    }
  }

  /** Nightly: re-applies anchor union-find over the whole index and archives finished clues. */
  consolidateClues(owner = this.defaultOwner, nowMs = Date.now()): ConsolidationReport {
    const report = consolidateClues(this.db, this.resolver.clues.index, owner, nowMs)
    this.graph.ppr.markDirty()
    return report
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
