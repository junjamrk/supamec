import type { DatabaseSync } from 'node:sqlite'
import { ensureBrainMemoryControlsSchema } from '../storage/migrations/100-brain-memory-controls.ts'
import { ensureClaimsStoreSchema } from '../storage/migrations/knowledge-v3.ts'
import {
  cascadingForgetClaimsInDb,
  inspectForgetTargetClaimsInDb,
  updateClaimInDb,
} from './claims-store/mutations.ts'
import { ClaimQueries } from './claims-store/queries.ts'
import { ProjectClaims } from './claims-store/project.ts'
import { referencesScopedPage } from './claims-store/scope.ts'
import {
  claimAt,
  getClaimDb,
  isMemoryPausedInDb,
  listSlotClaimsDb,
  queryClaimsInDb,
  reconcileClaimInDb,
} from './claims-store/reconcile.ts'
import {
  CLAIM_PREDICATE_SPECS,
  CLAIM_PREDICATES,
  computeClaimDecayFactor,
  CUSTOM_PREDICATE_RE,
  DECAY_TIER_TTL_MS,
  ensureClaimsSchema,
  ensureMemoryV3Schema,
  epochMsToIso,
  formatClaimProvenanceFootnote,
  isoToEpochMs,
  isCustomClaimPredicate,
  isValidClaimPredicate,
  mapClaimRow,
  mapSignalRow,
  MEMORY_V3_MIGRATION_SQL,
  memoryV3Migration,
  resolveClaimPredicateSpec,
  stableId,
  type ClaimCardinality,
  type ClaimDecayTier,
  type ClaimPredicate,
  type ClaimPredicateSpec,
  type ClaimReconcileEffect,
  type ClaimsStoreOptions,
  type ClaimStatus,
  type CoreClaimPredicate,
  type CustomClaimPredicate,
  type DisclosureRuleRecord,
  type KbClaimProvenance,
  type KbClaimRecord,
  type KbClaimSourceRecord,
  type LearningSignalKind,
  type LearningSignalRecord,
  type ReconcileClaimInput,
  type ReconcileClaimResult,
} from './claims-schema.ts'
import {
  normalizeSensitivity,
  normalizeTrustTag,
  type BrainKind,
  type SensitivityLevel,
} from './trust.ts'

export {
  CLAIM_PREDICATE_SPECS,
  CLAIM_PREDICATES,
  computeClaimDecayFactor,
  CUSTOM_PREDICATE_RE,
  DECAY_TIER_TTL_MS,
  ensureClaimsSchema,
  ensureMemoryV3Schema,
  epochMsToIso,
  formatClaimProvenanceFootnote,
  isoToEpochMs,
  isCustomClaimPredicate,
  isValidClaimPredicate,
  MEMORY_V3_MIGRATION_SQL,
  memoryV3Migration,
  resolveClaimPredicateSpec,
  type ClaimCardinality,
  type ClaimDecayTier,
  type ClaimPredicate,
  type ClaimPredicateSpec,
  type ClaimReconcileEffect,
  type ClaimsStoreOptions,
  type ClaimStatus,
  type CoreClaimPredicate,
  type CustomClaimPredicate,
  type DisclosureRuleRecord,
  type KbClaimProvenance,
  type KbClaimRecord,
  type KbClaimSourceRecord,
  type LearningSignalKind,
  type LearningSignalRecord,
  type ReconcileClaimInput,
  type ReconcileClaimResult,
}

/**
 * One instance per database: the Store creates it and everything that writes claims shares it, so the
 * change listeners (graph / recall invalidation) and the learning-signal handler see every write.
 * `ClaimsStore.open` / `openExisting` are only for tools, tests and engines that own their database.
 */
export class ClaimsStore extends ClaimQueries {
  readonly projectClaims: ProjectClaims
  private nowMs: () => number
  private onLearningSignal?: (signal: LearningSignalRecord) => void
  private readonly changeListeners = new Set<(brain?: BrainKind) => void>()
  private hasOwnerClaimStmt?: ReturnType<DatabaseSync['prepare']>
  private hasPredClaimStmt?: ReturnType<DatabaseSync['prepare']>

  constructor(db: DatabaseSync, nowMs: () => number = () => Date.now(), options: ClaimsStoreOptions = {}) {
    super(db)
    this.projectClaims = new ProjectClaims(db)
    this.nowMs = nowMs
    this.onLearningSignal = options.onLearningSignal
    if (options.onClaimsChanged) this.changeListeners.add(options.onClaimsChanged)
    if (options.initialize !== false) {
      ensureClaimsStoreSchema(db)
      ensureBrainMemoryControlsSchema(db)
    }
  }

  /** Standalone instance for tools, tests and engines that own their database. Production code uses `Store.claims`. */
  static open(db: DatabaseSync, nowMs?: () => number): ClaimsStore {
    return new ClaimsStore(db, nowMs)
  }

  /** Read-only standalone access when the claims schema may not exist yet; writes belong on `Store.claims`. */
  static openExisting(db: DatabaseSync | null | undefined, nowMs?: () => number): ClaimsStore | undefined {
    if (!db?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='kb_claims'").get()) return undefined
    return new ClaimsStore(db, nowMs, { initialize: false })
  }

  /** Called on every claim write that can change the graph, with the brain it touched when known. */
  onChange(listener: (brain?: BrainKind) => void): () => void {
    this.changeListeners.add(listener)
    return () => { this.changeListeners.delete(listener) }
  }

  /** The engine clock, for writes that carry no explicit timestamp. */
  useClock(nowMs: () => number): void {
    this.nowMs = nowMs
  }

  private notifyChanged(brain?: BrainKind): void {
    for (const listener of this.changeListeners) listener(brain)
  }

  setOnLearningSignal(handler: ((signal: LearningSignalRecord) => void) | undefined): void {
    this.onLearningSignal = handler
  }

  private withSavepoint<T>(work: () => T): T {
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT claims_v3_tx' : 'BEGIN IMMEDIATE')
    try {
      const res = work()
      this.db.exec(nested ? 'RELEASE claims_v3_tx' : 'COMMIT')
      return res
    } catch (err) {
      this.db.exec(nested ? 'ROLLBACK TO claims_v3_tx; RELEASE claims_v3_tx' : 'ROLLBACK')
      throw err
    }
  }

  listClaimSources(claimId: string): KbClaimSourceRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM kb_claim_sources WHERE claim_id = ? ORDER BY observed_at DESC, id ASC
    `).all(claimId)
    return rows.map(r => ({
      id: String(r.id),
      claimId: String(r.claim_id),
      sourceRef: String(r.source_ref),
      quote: r.quote == null ? null : String(r.quote),
      trustTag: normalizeTrustTag(r.trust_tag),
      observedAt: String(r.observed_at),
    }))
  }

  listEvidenceRows(owner: string, subjectId?: string, predicate?: string) {
    if (isMemoryPausedInDb(this.db, owner)) return []
    return this.db.prepare(`
      SELECT * FROM kb_claims WHERE owner = ? AND (? IS NULL OR subject_id = ?) AND (? IS NULL OR predicate = ?)
      ORDER BY t_valid_from DESC, t_recorded_at DESC
    `).all(owner, subjectId ?? null, subjectId ?? null, predicate ?? null, predicate ?? null)
  }

  getEvidenceRow(owner: string, claimId: string) {
    if (isMemoryPausedInDb(this.db, owner)) return undefined
    return this.db.prepare('SELECT * FROM kb_claims WHERE owner = ? AND claim_id = ?').get(owner, claimId)
  }

  getClaim(owner: string, claimId: string): KbClaimRecord | null {
    if (isMemoryPausedInDb(this.db, owner)) return null
    return getClaimDb(this.db, owner, claimId)
  }

  /** 到期清理可能还没跑。按给定时点判断这条证据是否仍有效。 */
  getClaimAt(owner: string, claimId: string, at: string): KbClaimRecord | null {
    if (isMemoryPausedInDb(this.db, owner)) return null
    const row = this.getEvidenceRow(owner, claimId)
    return row ? claimAt(row, at, at) : null
  }

  listSlotClaims(
    owner: string,
    brain: BrainKind,
    subjectId: string,
    predicate: ClaimPredicate | string,
    qualifier = '',
    includeInactive = false,
  ): KbClaimRecord[] {
    if (isMemoryPausedInDb(this.db, owner)) return []
    return listSlotClaimsDb(this.db, owner, brain, subjectId, predicate, qualifier, includeInactive)
  }

  reconcileClaim(input: ReconcileClaimInput): ReconcileClaimResult {
    const result = reconcileClaimInDb(this.db, this.nowMs, work => this.withSavepoint(work), input)
    if (result.action !== 'NOOP') this.notifyChanged(input.brain)
    return result
  }

  promoteVerifiedFacts(
    opts: Parameters<ClaimQueries['verifiedFactCandidates']>[0] & { dreamId: string },
    reviewed: readonly string[],
  ): string[] {
    if (isMemoryPausedInDb(this.db, opts.owner)) return []
    const promoted = this.withSavepoint(() => {
      const ids = this.verifiedFactCandidates(opts).filter(id => reviewed.includes(id))
      const record = this.db.prepare(`
        INSERT INTO kb_claim_sources(id, claim_id, source_ref, quote, trust_tag, observed_at)
        SELECT 'promotion:' || claim_id, claim_id, ? || decay_tier, NULL, 'agent_dreamed', ?
        FROM kb_claims WHERE claim_id = ?
      `)
      const retain = this.db.prepare("UPDATE kb_claims SET decay_tier = 'durable_1y' WHERE claim_id = ?")
      for (const id of ids) {
        record.run(`dream:${opts.dreamId}:`, new Date(opts.nowMs).toISOString(), id)
        retain.run(id)
      }
      return ids
    })
    if (promoted.length) this.notifyChanged(opts.brain)
    return promoted
  }

  revertDreamPromotions(owner: string, brain: BrainKind, dreamId: string): void {
    if (isMemoryPausedInDb(this.db, owner)) return
    const reverted = this.db.prepare(`
      UPDATE kb_claims AS c SET decay_tier = CASE s.source_ref WHEN :week THEN 'event_1w' ELSE 'commitment_3m' END
      FROM kb_claim_sources s
      WHERE c.owner = ? AND c.brain = ? AND c.decay_tier = 'durable_1y'
        AND s.id = 'promotion:' || c.claim_id AND s.source_ref IN (:week, :quarter)
    `).run({ week: `dream:${dreamId}:event_1w`, quarter: `dream:${dreamId}:commitment_3m` }, owner, brain)
    if (reverted.changes) this.notifyChanged(brain)
  }

  recordBlockedEdgeTombstone(
    owner: string,
    nodeA: string,
    nodeB: string,
    opts: { reason?: string; nowMs?: number } = {},
  ): boolean {
    if (isMemoryPausedInDb(this.db, owner)) return false
    try {
      const hasTable = Boolean(
        this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'blocked_edge_tombstones'").get(),
      )
      if (!hasTable) return false
      const [a, b] = nodeA <= nodeB ? [nodeA, nodeB] : [nodeB, nodeA]
      const ts = opts.nowMs ?? this.nowMs()
      this.db.prepare(`
        INSERT OR REPLACE INTO blocked_edge_tombstones(owner, node_a, node_b, reason, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(owner, a, b, opts.reason ?? 'owner_unlinked', ts)
      return true
    } catch {
      return false
    }
  }

  isEdgeTombstoned(
    owner: string,
    nodeA: string,
    nodeB: string,
    opts: { nowMs?: number; ttlDays?: number } = {},
  ): boolean {
    try {
      const hasTable = Boolean(
        this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'blocked_edge_tombstones'").get(),
      )
      if (!hasTable) return false
      const [a, b] = nodeA <= nodeB ? [nodeA, nodeB] : [nodeB, nodeA]
      const row = this.db.prepare(`
        SELECT created_at FROM blocked_edge_tombstones WHERE owner = ? AND node_a = ? AND node_b = ?
      `).get(owner, a, b) as { created_at?: number } | undefined
      if (!row || row.created_at == null) return false
      const ttlMs = (opts.ttlDays ?? 14) * 86_400_000
      const now = opts.nowMs ?? this.nowMs()
      return Number(row.created_at) + ttlMs > now
    } catch {
      return false
    }
  }

  listActiveBlockedEdgeTombstones(
    owner: string,
    nowMsArg?: number,
    ttlDays = 14,
  ): Array<{ owner: string; nodeA: string; nodeB: string; reason: string; createdAtMs: number; readdBlockedUntilIso: string }> {
    if (isMemoryPausedInDb(this.db, owner)) return []
    try {
      const hasTable = Boolean(
        this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'blocked_edge_tombstones'").get(),
      )
      if (!hasTable) return []
      const now = nowMsArg ?? this.nowMs()
      const ttlMs = ttlDays * 86_400_000
      const rows = this.db.prepare(`
        SELECT owner, node_a, node_b, reason, created_at
        FROM blocked_edge_tombstones
        WHERE owner = ?
        ORDER BY created_at DESC
      `).all(owner) as Array<{ owner: string; node_a: string; node_b: string; reason: string; created_at: number }>
      return rows
        .filter(r => Number(r.created_at) + ttlMs > now)
        .map(r => ({
          owner: String(r.owner),
          nodeA: String(r.node_a),
          nodeB: String(r.node_b),
          reason: String(r.reason),
          createdAtMs: Number(r.created_at),
          readdBlockedUntilIso: new Date(Number(r.created_at) + ttlMs).toISOString(),
        }))
    } catch {
      return []
    }
  }

  upvoteClaim(owner: string, claimId: string, atIso?: string): KbClaimRecord | null {
    if (isMemoryPausedInDb(this.db, owner)) throw new Error('Memory is paused by owner')
    const existing = this.getClaim(owner, claimId)
    if (!existing) return null
    const ts = atIso ?? new Date(this.nowMs()).toISOString()
    this.db.prepare(`
      UPDATE kb_claims
      SET upvote_count = upvote_count + 1, last_upvoted_at = ?
      WHERE owner = ? AND claim_id = ?
    `).run(ts, owner, claimId)
    return this.getClaim(owner, claimId)
  }

  retractClaim(
    owner: string,
    claimId: string,
    opts: { readdBlockedDays?: number, atIso?: string } = {},
  ): KbClaimRecord | null {
    if (isMemoryPausedInDb(this.db, owner)) throw new Error('Memory is paused by owner')
    const existing = this.getClaim(owner, claimId)
    if (!existing || existing.status === 'retracted') return existing
    const atMs = opts.atIso ? Date.parse(opts.atIso) : this.nowMs()
    const atIso = new Date(atMs).toISOString()
    const blockedDays = opts.readdBlockedDays ?? 14
    const readdBlockedUntil = blockedDays > 0
      ? new Date(atMs + blockedDays * 86_400_000).toISOString()
      : null
    this.db.prepare(`
      UPDATE kb_claims
      SET status = 'retracted', t_valid_to = MAX(t_valid_from, MIN(COALESCE(t_valid_to, :at), :at)),
          t_expired_at = COALESCE(t_expired_at, :at), readd_blocked_until = ?
      WHERE owner = ? AND claim_id = ? AND status != 'retracted'
    `).run({ at: atIso }, readdBlockedUntil, owner, claimId)
    this.notifyChanged(existing.brain)
    return this.getClaim(owner, claimId)
  }

  updateClaim(
    owner: string,
    claimId: string,
    patch: {
      value?: unknown
      qualifier?: string
      status?: ClaimStatus
      confidence?: number
      trustTag?: import('./trust.ts').TrustTag
    },
  ): KbClaimRecord | null {
    return updateClaimInDb({
      db: this.db,
      nowMs: this.nowMs,
      withSavepoint: work => this.withSavepoint(work),
      retractClaim: (o, cid) => this.retractClaim(o, cid),
      notifyChanged: b => this.notifyChanged(b),
      owner,
      claimId,
      patch,
    })
  }

  inspectForgetTargetClaims(
    owner: string,
    targetQueryOrId: string,
    opts: { brains?: readonly BrainKind[]; claimId?: string } = {},
  ): Array<{ claimId: string; brain: BrainKind; subjectId: string; valueText?: string; factToken: string }> {
    return inspectForgetTargetClaimsInDb(this.db, owner, targetQueryOrId, opts)
  }

  cascadingForgetClaims(
    owner: string,
    targetQueryOrId: string,
    opts: { brains?: readonly BrainKind[]; claimId?: string; nowMs?: number } = {},
  ): { purgedClaimIds: string[]; touchedBrains: BrainKind[]; touchedSubjects: string[]; forgottenFactTokens: string[] } {
    return cascadingForgetClaimsInDb({
      db: this.db,
      nowMs: this.nowMs,
      withSavepoint: work => this.withSavepoint(work),
      recordBlockedEdgeTombstone: (o, a, b, ropts) => this.recordBlockedEdgeTombstone(o, a, b, ropts),
      notifyChanged: b => this.notifyChanged(b),
      owner,
      targetQueryOrId,
      opts,
    })
  }

  resolveContested(
    owner: string,
    winnerClaimId: string,
    opts: { atIso?: string } = {},
  ): KbClaimRecord | null {
    if (isMemoryPausedInDb(this.db, owner)) throw new Error('Memory is paused by owner')
    const winner = this.getClaim(owner, winnerClaimId)
    if (!winner || (winner.status !== 'contested' && winner.status !== 'active')) return null
    const atIso = new Date(opts.atIso ?? this.nowMs()).toISOString()
    return this.withSavepoint(() => {
      const peers = this.listSlotClaims(owner, winner.brain, winner.subjectId, winner.predicate, winner.qualifier, false)
      for (const peer of peers) {
        if (peer.claimId === winner.claimId) continue
        this.db.prepare(`
          UPDATE kb_claims
          SET status = 'superseded', t_valid_to = MAX(t_valid_from, MIN(COALESCE(t_valid_to, :at), :at)), t_expired_at = :at
          WHERE claim_id = ?
        `).run({ at: atIso }, peer.claimId)
      }
      this.db.prepare("UPDATE kb_claims SET status = 'active' WHERE claim_id = ?").run(winner.claimId)
      this.notifyChanged(winner.brain)
      return this.getClaim(owner, winner.claimId)
    })
  }

  /**
   * Empties facts learned only from these messages. The emptied row stays, so the next pass over the pages
   * still knows whose page to clean.
   */
  eraseBySourceRefs(owner: string, sourceRefs: readonly string[]): number {
    const refs = JSON.stringify(sourceRefs)
    this.db.prepare(`DELETE FROM kb_claim_sources WHERE source_ref IN (SELECT value FROM json_each(?))
      AND claim_id IN (SELECT claim_id FROM kb_claims WHERE owner=? AND consolidation_scope='agent_consolidated')`).run(refs, owner)
    return Number(this.db.prepare(`UPDATE kb_claims SET status='retracted', value_json='""', source_quote=NULL
      WHERE owner=? AND consolidation_scope='agent_consolidated' AND source_ref IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM kb_claim_sources s WHERE s.claim_id=kb_claims.claim_id)`).run(owner, refs).changes)
  }

  /** Everyone the work brain ever held a fact about, including facts that have ended. */
  personSubjects(owner: string): string[] {
    return this.db.prepare(`SELECT DISTINCT subject_id AS id FROM kb_claims
      WHERE owner=? AND brain='work' AND (subject_id GLOB 'people/*' OR subject_id GLOB 'person:*')`)
      .all(owner).map(row => String(row.id))
  }

  /** Subjects of the work claims taken from any of these sources. */
  subjectsFrom(owner: string, sourceRefs: readonly string[]): string[] {
    return this.db.prepare(`SELECT DISTINCT subject_id AS id FROM kb_claims
      WHERE owner=? AND brain='work' AND source_ref IN (SELECT value FROM json_each(?))`)
      .all(owner, JSON.stringify(sourceRefs)).map(row => String(row.id))
  }

  /** Files everything known about one subject under another, when both turn out to be the same person. */
  moveSubject(owner: string, from: string, to: string): void {
    this.db.prepare('UPDATE kb_claims SET subject_id=? WHERE owner=? AND subject_id=?').run(to, owner, from)
    this.notifyChanged('work')
  }

  queryClaims(opts: {
    owner: string
    brain?: BrainKind
    brains?: readonly BrainKind[]
    subjectId?: string
    subjectIds?: readonly string[]
    keywords?: readonly string[]
    predicate?: ClaimPredicate | string
    status?: ClaimStatus | 'open' | 'all'
    asOfIso?: string
    validAtIso?: string
    maxSensitivity?: SensitivityLevel
    isExternalCaller?: boolean
    limit?: number
    ignorePause?: boolean
  }): Array<KbClaimRecord & { effectiveRankWeight: number }> {
    return queryClaimsInDb(this.db, this.nowMs, opts, this.projectClaims)
  }

  hasClaims(owner: string, predicate?: string): boolean {
    try {
      if (predicate) {
        this.hasPredClaimStmt ??= this.db.prepare('SELECT 1 FROM kb_claims WHERE owner = ? AND predicate = ? LIMIT 1')
        return Boolean(this.hasPredClaimStmt.get(owner, predicate))
      }
      this.hasOwnerClaimStmt ??= this.db.prepare('SELECT 1 FROM kb_claims WHERE owner = ? LIMIT 1')
      return Boolean(this.hasOwnerClaimStmt.get(owner))
    } catch {
      return false
    }
  }

  queryActiveClaims(opts: Parameters<ClaimsStore['queryClaims']>[0]): Array<KbClaimRecord & { effectiveRankWeight: number }> {
    return this.queryClaims(opts)
  }

  expireStaleClaims(owner: string, brain: BrainKind, nowIso?: string): number {
    const nowMs = nowIso ? Date.parse(nowIso) : this.nowMs()
    const tsIso = new Date(nowMs).toISOString()
    const rows = this.db.prepare(`
      SELECT * FROM kb_claims
      WHERE owner = ? AND brain = ? AND status = 'active' AND (decay_tier != 'evergreen' OR t_valid_to IS NOT NULL)
    `).all(owner, brain).map(r => mapClaimRow(r))

    let count = 0
    for (const c of rows) {
      if (referencesScopedPage(JSON.stringify(c))) continue
      const ttl = DECAY_TIER_TTL_MS[c.decayTier]
      const anchorMs = Date.parse(c.lastUpvotedAt ?? c.tValidFrom ?? c.tRecordedAt)
      const end = Math.min(anchorMs + ttl, c.tValidTo ? Date.parse(c.tValidTo) : Infinity)
      if (end <= nowMs) {
        const result = this.db.prepare(`
          UPDATE kb_claims
          SET status = 'expired', t_valid_to = ?, t_expired_at = ?
          WHERE claim_id = ? AND status = 'active'
        `).run(new Date(end).toISOString(), c.tValidTo && end === Date.parse(c.tValidTo) ? c.tRecordedAt : tsIso, c.claimId)
        count += Number(result.changes)
      }
    }
    if (count) this.notifyChanged(brain)
    return count
  }

  // ---- Learning Signals ----
  recordLearningSignal(input: {
    signalId?: string
    owner: string
    kind: LearningSignalKind
    scopeKey?: string | null
    brain?: BrainKind
    sensitivity?: SensitivityLevel
    payload: unknown
    createdAt?: string
  }): LearningSignalRecord {
    const brain = input.brain ?? 'work'
    const sensitivity = normalizeSensitivity(input.sensitivity ?? (brain === 'private' ? 'l4' : 'normal'))
    if (brain === 'work' && sensitivity === 'l4') {
      throw new Error('Loophole 6 blocked: L4 learning signal cannot be tagged as work brain')
    }
    const createdAt = input.createdAt ?? new Date(this.nowMs()).toISOString()
    const signalId = input.signalId ?? stableId('sig', [input.owner, input.kind, input.scopeKey ?? '', input.payload, createdAt])
    const payloadJson = JSON.stringify(input.payload ?? {})
    if (isMemoryPausedInDb(this.db, input.owner)) {
      return {
        signalId,
        owner: input.owner,
        kind: input.kind,
        scopeKey: input.scopeKey ?? null,
        brain,
        sensitivity,
        payload: input.payload ?? {},
        payloadJson,
        processedByDreamId: 'paused_skipped',
        createdAt,
      }
    }

    this.db.prepare(`
      INSERT INTO learning_signals(
        signal_id, owner, kind, scope_key, brain, sensitivity, payload_json, processed_by_dream_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
      ON CONFLICT(signal_id) DO UPDATE SET
        payload_json = excluded.payload_json,
        created_at = excluded.created_at
    `).run(signalId, input.owner, input.kind, input.scopeKey ?? null, brain, sensitivity, payloadJson, createdAt)

    const row = this.db.prepare('SELECT * FROM learning_signals WHERE signal_id = ?').get(signalId)!
    const mapped = mapSignalRow(row)
    if (this.onLearningSignal) {
      try {
        this.onLearningSignal(mapped)
      } catch {
        // Real-time learning callback failures must never break signal persistence
      }
    }
    return mapped
  }

  queryLearningSignals(opts: {
    owner: string
    brain?: BrainKind
    kind?: LearningSignalKind
    scopeKey?: string
    unprocessedOnly?: boolean
    limit?: number
  }): LearningSignalRecord[] {
    if (isMemoryPausedInDb(this.db, opts.owner)) return []
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)))
    const rows = this.db.prepare(`
      SELECT * FROM learning_signals
      WHERE owner = ?
        AND (? IS NULL OR brain = ?)
        AND (? IS NULL OR kind = ?)
        AND (? IS NULL OR scope_key = ?)
        AND (? = 0 OR processed_by_dream_id IS NULL)
      ORDER BY created_at DESC, signal_id DESC
    `).iterate(
      opts.owner,
      opts.brain ?? null,
      opts.brain ?? null,
      opts.kind ?? null,
      opts.kind ?? null,
      opts.scopeKey ?? null,
      opts.scopeKey ?? null,
      opts.unprocessedOnly ? 1 : 0,
    )
    const signals: LearningSignalRecord[] = []
    for (const row of rows) {
      const signal = mapSignalRow(row)
      if (!opts.scopeKey && (referencesScopedPage(signal.scopeKey ?? '') || referencesScopedPage(signal.payloadJson))) continue
      signals.push(signal)
      if (signals.length === limit) break
    }
    return signals
  }

  markSignalsProcessed(owner: string, signalIds: readonly string[], dreamId: string): number {
    if (isMemoryPausedInDb(this.db, owner)) return 0
    if (signalIds.length === 0) return 0
    const placeholders = signalIds.map(() => '?').join(', ')
    const res = this.db.prepare(`
      UPDATE learning_signals
      SET processed_by_dream_id = ?
      WHERE owner = ? AND signal_id IN (${placeholders})
    `).run(dreamId, owner, ...signalIds)
    return Number(res.changes ?? 0)
  }

  // ---- Disclosure Rules ----
  upsertDisclosureRule(input: {
    ruleId?: string
    owner: string
    scopeKey: string
    pattern: string
    label: string
    action: 'hard_block' | 'redact'
    createdAt?: string
  }): DisclosureRuleRecord {
    if (isMemoryPausedInDb(this.db, input.owner)) throw new Error('Memory is paused by owner')
    const ruleId = input.ruleId ?? stableId('disc', [input.owner, input.scopeKey, input.pattern])
    const createdAt = input.createdAt ?? new Date(this.nowMs()).toISOString()
    this.db.prepare(`
      INSERT INTO disclosure_rules(rule_id, owner, scope_key, pattern, label, action, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(rule_id) DO UPDATE SET
        pattern = excluded.pattern,
        label = excluded.label,
        action = excluded.action
    `).run(ruleId, input.owner, input.scopeKey, input.pattern, input.label, input.action, createdAt)
    const row = this.db.prepare('SELECT * FROM disclosure_rules WHERE rule_id = ?').get(ruleId)!
    return {
      ruleId: String(row.rule_id),
      owner: String(row.owner),
      scopeKey: String(row.scope_key),
      pattern: String(row.pattern),
      label: String(row.label),
      action: String(row.action) as 'hard_block' | 'redact',
      createdAt: String(row.created_at),
    }
  }

  listDisclosureRules(owner: string, scopeKey?: string): DisclosureRuleRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM disclosure_rules
      WHERE owner = ? AND (? IS NULL OR scope_key = ? OR scope_key = '*' OR scope_key = 'global')
      ORDER BY created_at DESC
    `).all(owner, scopeKey ?? null, scopeKey ?? null)
    return rows.map(row => ({
      ruleId: String(row.rule_id),
      owner: String(row.owner),
      scopeKey: String(row.scope_key),
      pattern: String(row.pattern),
      label: String(row.label),
      action: String(row.action) as 'hard_block' | 'redact',
      createdAt: String(row.created_at),
    }))
  }
}
