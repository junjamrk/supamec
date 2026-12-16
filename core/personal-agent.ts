import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { knowledgeMigration, KnowledgeRepository } from './knowledge/repository.ts'

export interface LegacyMemoryWriterPort {
  write(input: {
    owner: string
    brain: 'private' | 'work'
    subjectId: string
    predicate: string
    qualifier?: string
    value: unknown
    sourceRef: string
    sourceQuote?: string
    trustTag?: string
    sensitivity?: string
    at?: number
  }): unknown
}
import type { Claim } from './knowledge/select.ts'
import { documentMigration } from './knowledge/project-document.ts'
import { buildCorrection, CorrectionError, revisionRef, type OwnerEdit } from './knowledge/correction.ts'
import { DraftRepository, intentMigration } from './intents/drafts.ts'
import { notificationMigration, OwnerInbox } from './notifications/inbox.ts'
import { watchMigration, WatchRepository, type SavedDecision } from './watch/repository.ts'
import { Snoozes } from './storage/snoozes.ts'
import { IgnoreRules } from './rules/ignore-rules.ts'
import { decideWatch, type Watch, type WatchInput, type SourceSnapshot } from './watch/decide.ts'

export const personalMigrations = [intentMigration, notificationMigration, knowledgeMigration, watchMigration, documentMigration, {
  id: '009-watch-inputs', dependsOn: [knowledgeMigration.id, watchMigration.id], sql: `
    CREATE TABLE watch_observations(owner TEXT NOT NULL,project TEXT NOT NULL,entity TEXT NOT NULL,ref TEXT NOT NULL,
      observed_at INTEGER NOT NULL,recorded_at INTEGER NOT NULL,data TEXT NOT NULL, PRIMARY KEY(owner,project,entity,ref,recorded_at));
    CREATE INDEX watch_observation_time ON watch_observations(owner,project,entity,observed_at DESC,recorded_at DESC);
    CREATE TABLE decision_inputs(decision_id INTEGER PRIMARY KEY REFERENCES decisions(id),owner TEXT NOT NULL,data TEXT NOT NULL);`,
}, {
  id: '010-knowledge-boundaries', dependsOn: [knowledgeMigration.id], sql: `
    CREATE TABLE knowledge_boundaries(owner TEXT NOT NULL, project TEXT NOT NULL, subject TEXT NOT NULL, boundary_at INTEGER NOT NULL,
      PRIMARY KEY(owner,project,subject,boundary_at));
    CREATE INDEX knowledge_boundaries_due ON knowledge_boundaries(owner,boundary_at);
    INSERT OR IGNORE INTO knowledge_boundaries SELECT owner,project,subject,json_extract(data,'$.validFrom') FROM knowledge_claims
      WHERE json_extract(data,'$.validFrom')>recorded_at AND json_extract(data,'$.status')!='candidate';
    INSERT OR IGNORE INTO knowledge_boundaries SELECT owner,project,subject,json_extract(data,'$.validTo') FROM knowledge_claims
      WHERE json_extract(data,'$.validTo')>recorded_at AND json_extract(data,'$.status')!='candidate';`,
}, {
  id: '011-owner-corrections', dependsOn: ['010-knowledge-boundaries'], sql: `
    CREATE TABLE owner_corrections(owner TEXT NOT NULL, request_id TEXT NOT NULL, claim_id TEXT NOT NULL,
      base_revision INTEGER NOT NULL, value TEXT NOT NULL, revision INTEGER NOT NULL, impact TEXT NOT NULL,
      PRIMARY KEY(owner, request_id), FOREIGN KEY(claim_id,revision) REFERENCES knowledge_claims(id,revision));`,
}]
export interface CorrectionImpact { watches: string[], decisions: number[], drafts: string[] }
export interface PersonalPolicy {
  knowledgeEnabled: boolean
  settings(watch: Watch): WatchInput['policy']
  canRead(claim: Claim): boolean
  readSource(watch: Watch, at: number): Promise<SourceSnapshot | null>
}
export interface CheckedWatchSource {
  current?(watch:Watch,evidence:SourceSnapshot):boolean
  read(watch: Watch): Promise<SourceSnapshot | null>
  canDeliver(watch: Watch, evidence: SourceSnapshot): Promise<boolean>
}
export interface DecisionInputs { claims: readonly Claim[], observation: SourceSnapshot | null }
export interface KnowledgeConflictEvent {
  owner: string
  project: string
  subject: string
  claims: readonly Claim[] | null
  at: number
}

const sourceRetryMs = 300_000
const watchReadConcurrency = 4

/** Coordinates the host-verified personal sources in the same transaction domain as the archive. */
export class PersonalAgent {
  readonly knowledge: KnowledgeRepository
  readonly watches: WatchRepository
  readonly drafts: DraftRepository
  readonly snoozes: Snoozes
  readonly rules: IgnoreRules
  readonly inbox: OwnerInbox
  private listeners = new Set<() => void>()
  private conflictListener?: (event: KnowledgeConflictEvent) => void
  private db: DatabaseSync
  private memoryRouter: LegacyMemoryWriterPort | null = null
  private legacyKnowledgeWritesRetired = false
  constructor(db: DatabaseSync) {
    this.db = db
    this.snoozes = new Snoozes(db)
    this.rules = new IgnoreRules(db)
    this.knowledge = new KnowledgeRepository(db)
    this.watches = new WatchRepository(db)
    this.inbox = new OwnerInbox(db)
    this.drafts = new DraftRepository(db)
  }
  attachMemoryRouter(router: LegacyMemoryWriterPort | null, options: { retireLegacyKnowledgeWrites?: boolean } = {}) {
    this.memoryRouter = router
    if (options.retireLegacyKnowledgeWrites !== undefined) {
      this.legacyKnowledgeWritesRetired = options.retireLegacyKnowledgeWrites
    } else if (router) {
      this.legacyKnowledgeWritesRetired = true
    }
  }
  retireLegacyKnowledgeWrites(retired = true) {
    this.legacyKnowledgeWritesRetired = retired
  }
  isLegacyKnowledgeWritesRetired(): boolean {
    return this.legacyKnowledgeWritesRetired
  }
  setConflictListener(listener: ((event: KnowledgeConflictEvent) => void) | undefined) {
    this.conflictListener = listener
  }
  private reportConflict(owner: string, project: string, subject: string, at: number, validAt = at) {
    if (!this.conflictListener) return
    const conflict = this.legacyKnowledgeWritesRetired || this.memoryRouter
      ? this.detectKbConflict({ owner, reader: owner, project, subject, asOf: at, validAt })
      : this.knowledge.detectConflict({ owner, reader: owner, project, subject, asOf: at, validAt })
    this.conflictListener({ owner, project, subject, claims: conflict, at })
  }
  onWorkCommitted(listener: () => void) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private notify() {
    if (this.listeners.size) queueMicrotask(() => { for (const listener of this.listeners) listener() })
  }
  nextWakeAt(owner: string): number | null {
    const row = this.db.prepare(`SELECT min(at) AS at FROM (
      SELECT MIN(j.run_at) AS at FROM wake_jobs j JOIN watches w ON w.id=j.watch_id WHERE w.owner=? AND j.status='pending'
      UNION ALL SELECT MIN(d.as_of) FROM watch_owner_outputs o JOIN decisions d ON d.id=o.decision_id JOIN watches w ON w.id=o.watch_id
        WHERE w.owner=? AND w.generation=o.generation AND o.status='pending'
      UNION ALL SELECT MIN(boundary_at) FROM knowledge_boundaries WHERE owner=?)`).get(owner,owner,owner)
    return row?.at == null ? null : Number(row.at)
  }
  private activateBoundaries(owner: string, at: number) {
    this.write(() => {
      const rows = this.db.prepare(`SELECT project,subject,boundary_at FROM knowledge_boundaries WHERE owner=? AND boundary_at<=?
        ORDER BY boundary_at,project,subject`).all(owner,at)
      for (const row of rows) {
        const boundary = Number(row.boundary_at), project = String(row.project), subject = String(row.subject)
        const scope = {owner,reader:owner,project,subject,asOf:at,validAt:boundary}
        const previous = this.selectClaimsForScope({...scope, validAt:boundary-1}).map(revisionRef)
        const active = this.selectClaimsForScope(scope).map(revisionRef)
        if (!isDeepStrictEqual(active,previous)) {
          for (const old of previous) if (!active.includes(old)) this.drafts.invalidateKnowledge(owner,project,old,at)
          for (const id of this.watches.affected(owner,project,'subject',subject)) {
            this.watches.enqueue(id, 'knowledge-boundary/'+boundary, at, 'correction')
          }
        }
        this.reportConflict(owner, project, subject, at, boundary)
        this.db.prepare('DELETE FROM knowledge_boundaries WHERE owner=? AND project=? AND subject=? AND boundary_at=?')
          .run(owner,project,subject,boundary)
      }
    })
  }
  private write<T>(action: () => T): T {
    this.db.exec('SAVEPOINT personal_turn')
    try { const result = action(); this.db.exec('RELEASE personal_turn'); return result }
    catch (error) { this.db.exec('ROLLBACK TO personal_turn; RELEASE personal_turn'); throw error }
  }
  create(watch: Watch, at: number) {
    this.write(() => { this.watches.create(watch); this.signal(watch.id, watch.goalRef, at) })
  }
  watch(id: string): Watch | undefined {
    const row = this.db.prepare('SELECT data FROM watches WHERE id=?').get(id)
    return row ? JSON.parse(String(row.data)) as Watch : undefined
  }
  signal(watchId: string, ref: string, at: number) {
    const added = this.watches.enqueue(watchId,ref,at)
    if (added) this.notify()
    return added
  }
  obligationChanged(owner:string, project:string, entity:string, id:string, requestId:string, at:number) {
    for(const key of this.watches.affected(owner,project,'entity',entity)) {
      const watch=this.watch(key)
      if(!watch)continue
      const snapshot=this.latest(watch,at)
      if(snapshot && this.snoozes.binding(watch,snapshot.ref)?.id===id)this.signal(key,'owner-action/'+requestId,at)
    }
  }
  remember(input: Omit<Claim,'recordedAt'>, at: number) {
    if (this.legacyKnowledgeWritesRetired || this.memoryRouter) {
      const claim: Claim = { ...input, recordedAt: at }
      const impact: CorrectionImpact = { watches: [], decisions: [], drafts: [] }
      const qualifier = input.subject
      const subjectId = `${input.project}:${input.subject}`
      const sourceRef = input.source?.ref || `personal-agent:${input.project}`
      const isPrivate = input.readers.length === 1 && input.readers[0] === input.owner
      const brain: 'private' | 'work' = isPrivate ? 'private' : 'work'
      const sensitivity = isPrivate ? 'l4' : 'normal'
      const trustTag = input.authority === 'owner' || input.authority === 'project_decider'
        ? 'owner_verified'
        : 'repo_declared'
      const kbStatus = input.status === 'candidate'
        ? 'contested'
        : input.status === 'withdrawn'
          ? 'retracted'
          : 'active'
      const hasKbClaims = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'kb_claims'").get())
      const scope = { owner: input.owner, reader: input.owner, project: input.project, subject: input.subject, asOf: at, validAt: at }
      const before = this.selectClaimsForScope(scope)

      if (this.memoryRouter && kbStatus === 'active') {
        void this.memoryRouter.write({
          owner: input.owner,
          brain,
          subjectId,
          predicate: 'status_note',
          qualifier,
          value: input.value,
          sourceRef,
          sourceQuote: String(input.value),
          trustTag,
          sensitivity,
          at,
        })
      } else if (hasKbClaims) {
        const tsIso = new Date(at).toISOString()
        const claimId = `pa_${createHash('sha256').update(`${input.owner}|${input.id}|${input.revision}|${at}`).digest('hex').slice(0, 20)}`
        if (input.supersedes !== null || kbStatus === 'retracted') {
          this.db.prepare(`
            UPDATE kb_claims
            SET status = ?, t_expired_at = ?
            WHERE owner = ? AND brain = ? AND subject_id = ? AND qualifier = ? AND status = 'active'
          `).run(kbStatus === 'retracted' ? 'retracted' : 'superseded', tsIso, input.owner, brain, subjectId, qualifier)
        }
        this.db.prepare(`
          INSERT OR REPLACE INTO kb_claims (
            claim_id, owner, brain, subject_id, predicate, qualifier, value_json,
            cardinality, decay_tier, trust_tag, sensitivity, status, supersedes_id,
            t_valid_from, t_valid_to, t_recorded_at, t_expired_at, source_ref, source_quote, confidence
          ) VALUES (?, ?, ?, ?, 'status_note', ?, ?, 'multi', 'durable_1y', ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 0.9)
        `).run(
          claimId,
          input.owner,
          brain,
          subjectId,
          qualifier,
          JSON.stringify(input.value),
          trustTag,
          sensitivity,
          kbStatus,
          new Date(input.validFrom ?? at).toISOString(),
          input.validTo != null ? new Date(input.validTo).toISOString() : null,
          tsIso,
          kbStatus === 'retracted' ? tsIso : null,
          sourceRef,
          String(input.value),
        )
      }
      if (claim.status !== 'candidate') {
        for (const boundary of [input.validFrom, input.validTo]) {
          if (boundary !== null && boundary > at) {
            this.db.prepare('INSERT OR IGNORE INTO knowledge_boundaries VALUES(?,?,?,?)')
              .run(input.owner, input.project, input.subject, boundary)
          }
        }
        const active = new Set(this.selectClaimsForScope(scope).map(revisionRef))
        for (const previous of before) {
          if (!active.has(revisionRef(previous))) {
            impact.drafts.push(...this.drafts.invalidateKnowledge(input.owner, input.project, revisionRef(previous), at))
          }
        }
        for (const id of this.watches.affected(input.owner, input.project, 'subject', input.subject)) {
          this.watches.enqueue(id, revisionRef(claim), at, 'correction')
          impact.watches.push(id)
        }
        this.reportConflict(input.owner, input.project, input.subject, at, at)
      }
      this.notify()
      return { added: true, claim, impact }
    }
    return this.write(() => {
      const scope = { owner:input.owner, reader:input.owner, project:input.project, subject:input.subject, asOf:at, validAt:at }
      const before = this.knowledge.select(scope)
      const saved = this.knowledge.append(input, at)
      const impact: CorrectionImpact = { watches: [], decisions: [], drafts: [] }
      if (saved.added && saved.claim.status !== 'candidate') {
        for (const boundary of [input.validFrom,input.validTo]) {
          if (boundary !== null && boundary > at) this.db.prepare('INSERT OR IGNORE INTO knowledge_boundaries VALUES(?,?,?,?)')
            .run(input.owner,input.project,input.subject,boundary)
        }
        const active = new Set(this.knowledge.select(scope).map(revisionRef))
        for (const previous of before) {
          if (!active.has(revisionRef(previous))) {
            impact.drafts.push(...this.drafts.invalidateKnowledge(input.owner, input.project, revisionRef(previous), at))
          }
        }
        for (const id of this.watches.affected(input.owner, input.project, 'subject', input.subject)) {
          this.watches.enqueue(id, revisionRef(saved.claim), at, 'correction')
          impact.watches.push(id)
        }
        this.reportConflict(input.owner, input.project, input.subject, at, at)
      }
      if (saved.added) this.notify()
      return { ...saved, impact }
    })
  }

  knowledgeValueKind(claim: Claim): 'duration_ms' | 'text' | 'mixed' {
    const ids = this.watches.affected(claim.owner, claim.project, 'subject', claim.subject)
    const kinds = new Set(ids.map(id => this.watch(id)?.predicate.kind))
    if (!kinds.has('elapsed')) return 'text'
    return kinds.size === 1 ? 'duration_ms' : 'mixed'
  }

  correct(owner: string, id: string, edit: OwnerEdit, at: number, allowed: (claim: Claim) => boolean, readable: (claim: Claim) => boolean) {
    return this.write(() => {
      const head = this.knowledge.revision(owner, id, at)
      const base = this.knowledge.revision(owner, id, at, edit.baseRevision)
      if (!head || !base || !allowed(head) || !allowed(base)) throw new CorrectionError(404, 'Not found')
      const receipt = this.db.prepare('SELECT * FROM owner_corrections WHERE owner=? AND request_id=?').get(owner, edit.requestId)
      if (receipt) {
        if (receipt.claim_id !== id || receipt.base_revision !== edit.baseRevision || receipt.value !== edit.value) {
          throw new CorrectionError(409, 'Request already used')
        }
        const version = this.knowledge.revision(owner, id, at, Number(receipt.revision))
        if (!version || !readable(version)) throw new CorrectionError(404, 'Not found')
        return { version, impact: JSON.parse(String(receipt.impact)) as CorrectionImpact }
      }
      const next = buildCorrection(head, edit, at)
      const kind = this.knowledgeValueKind(head)
      if (kind === 'mixed') throw new CorrectionError(409, 'Ambiguous knowledge units')
      if (kind === 'duration_ms' && (!/^(0|[1-9]\d*)$/.test(edit.value) || !Number.isSafeInteger(Number(edit.value)) ||
        !Number.isSafeInteger(at + Number(edit.value)))) throw new CorrectionError(400, 'Invalid duration in milliseconds')
      if (!readable({ ...next, recordedAt: at })) throw new CorrectionError(403, 'Correction outside authorized scope')
      const { claim: version, impact } = this.remember(next, at)
      impact.drafts = [...new Set(impact.drafts)]
      impact.decisions = this.db.prepare(`SELECT d.id FROM decisions d JOIN watches w ON d.watch_id=w.id
        WHERE w.owner=? AND w.project=? AND EXISTS (
          SELECT 1 FROM json_each(d.data,'$.knowledgeRefs') WHERE value=?) ORDER BY d.id`)
        .all(owner, head.project, revisionRef(base)).map(row => Number(row.id))
      this.db.prepare('INSERT INTO owner_corrections VALUES(?,?,?,?,?,?,?)')
        .run(owner, edit.requestId, id, edit.baseRevision, edit.value, version.revision, JSON.stringify(impact))
      return { version, impact }
    })
  }

  private persistSnapshot(snapshot: SourceSnapshot): boolean {
    if (!Number.isSafeInteger(snapshot.observedAt) || !Number.isSafeInteger(snapshot.recordedAt) || snapshot.observedAt > snapshot.recordedAt ||
        !Number.isSafeInteger(snapshot.freshUntil) || ![snapshot.ref,snapshot.owner,snapshot.project,snapshot.entity].every(s => s.trim())) {
      throw new Error('Invalid observation scope or clock')
    }
    const {owner,project,entity,ref,observedAt,recordedAt} = snapshot
    const res = this.db.prepare('INSERT INTO watch_observations VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING')
      .run(owner,project,entity,ref,observedAt,recordedAt,JSON.stringify(snapshot))
    if (res.changes) return true
    const row = this.db.prepare('SELECT data FROM watch_observations WHERE owner=? AND project=? AND entity=? AND ref=? AND recorded_at=?')
      .get(owner, project, entity, ref, recordedAt)!
    if (!isDeepStrictEqual(JSON.parse(String(row.data)), snapshot)) throw new Error('Observation revision collision')
    return false
  }
  observe(snapshot: SourceSnapshot) {
    this.write(() => {
      if (!this.persistSnapshot(snapshot)) return
      // Preserve the business times and declared measure values, dropping transport receipt time only.
      const payload = [snapshot.ref,snapshot.observedAt,snapshot.freshUntil,snapshot.closed,
        Object.keys(snapshot.measures).sort().map(k => [k,snapshot.measures[k]])]
      const version = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
      for (const id of this.watches.affected(snapshot.owner,snapshot.project,'entity',snapshot.entity)) this.signal(id,`observation/${version}`,snapshot.recordedAt)
    })
  }
  private latest(watch: Watch, at: number): SourceSnapshot | null {
    const row = this.db.prepare(`SELECT data FROM watch_observations WHERE owner=? AND project=? AND entity=? AND recorded_at<=? AND observed_at<=?
      ORDER BY observed_at DESC,recorded_at DESC,ref DESC LIMIT 1`).get(watch.owner,watch.project,watch.entity,at,at)
    return row ? JSON.parse(String(row.data)) as SourceSnapshot : null
  }
  trace(decisionId: number, owner: string): DecisionInputs | null {
    const row = this.db.prepare('SELECT data FROM decision_inputs WHERE decision_id=? AND owner=?').get(decisionId,owner)
    return row ? JSON.parse(String(row.data)) as DecisionInputs : null
  }
  private queryKbClaims(
    query: { owner: string, reader: string, project: string, subject: string, validAt: number, asOf: number },
    canRead: (claim: Claim) => boolean = () => true,
  ): Claim[] {
    const hasKbClaims = Boolean(this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'kb_claims'").get())
    if (!hasKbClaims) return []
    const subjectKey = `${query.project}:${query.subject}`
    const asOfIso = new Date(query.asOf).toISOString()
    const validIso = new Date(query.validAt).toISOString()
    const rows = this.db.prepare(`
      SELECT claim_id, owner, brain, subject_id, predicate, qualifier, value_json,
             trust_tag, sensitivity, status, t_valid_from, t_valid_to, t_recorded_at, source_ref
      FROM kb_claims
      WHERE owner = ?
        AND (subject_id = ? OR (subject_id = ? AND qualifier = ?))
        AND status = 'active'
        AND t_recorded_at <= ?
        AND t_valid_from <= ?
        AND (t_valid_to IS NULL OR t_valid_to > ?)
      ORDER BY t_recorded_at ASC, rowid ASC
    `).all(query.owner, subjectKey, query.subject, query.subject, asOfIso, validIso, validIso) as Array<Record<string, unknown>>

    const visible: Claim[] = []
    for (const row of rows) {
      let parsedValue: unknown
      try {
        parsedValue = JSON.parse(String(row.value_json ?? '""'))
      } catch {
        parsedValue = String(row.value_json ?? '')
      }
      const value = typeof parsedValue === 'string' ? parsedValue : JSON.stringify(parsedValue)
      const validFromMs = Date.parse(String(row.t_valid_from))
      const validToMs = row.t_valid_to == null ? null : Date.parse(String(row.t_valid_to))
      const recordedAtMs = Date.parse(String(row.t_recorded_at))
      const claim: Claim = {
        id: String(row.claim_id),
        revision: 1,
        supersedes: null,
        owner: String(row.owner),
        project: query.project,
        subject: query.subject,
        readers: [String(row.owner)],
        validFrom: Number.isFinite(validFromMs) ? validFromMs : query.validAt,
        validTo: validToMs !== null && Number.isFinite(validToMs) ? validToMs : null,
        recordedAt: Number.isFinite(recordedAtMs) ? recordedAtMs : query.asOf,
        status: 'accepted',
        source: {
          kind: 'observation',
          ref: String(row.source_ref ?? `kb_claims:${query.project}`),
          version: String(row.t_recorded_at ?? ''),
          anchor: String(row.claim_id),
        },
        authority: String(row.trust_tag) === 'owner_verified' ? 'owner' : 'inferred',
        value,
      }
      if (claim.readers.includes(query.reader) && canRead(claim)) {
        visible.push(claim)
      }
    }
    return visible
  }

  private detectKbConflict(
    query: { owner: string, reader: string, project: string, subject: string, validAt: number, asOf: number },
    canRead: (claim: Claim) => boolean = () => true,
  ): readonly Claim[] | null {
    const kb = this.queryKbClaims(query, canRead)
    if (kb.length > 0) {
      return new Set(kb.map(c => c.value)).size > 1 ? kb : null
    }
    return this.knowledge.detectConflict(query, canRead)
  }

  private selectClaimsForScope(
    query: { owner: string, reader: string, project: string, subject: string, validAt: number, asOf: number },
    canRead: (claim: Claim) => boolean = () => true,
  ): readonly Claim[] {
    if (this.legacyKnowledgeWritesRetired || this.memoryRouter) {
      const kb = this.queryKbClaims(query, canRead)
      if (kb.length > 0) {
        return new Set(kb.map(c => c.value)).size > 1 ? [] : kb
      }
    }
    return this.knowledge.select(query, canRead)
  }

  private claims(watch: Watch, at: number, policy: PersonalPolicy) {
    if (!policy.knowledgeEnabled) return []
    return this.selectClaimsForScope(
      { owner: watch.owner, reader: watch.owner, project: watch.project, subject: watch.subject, validAt: at, asOf: at },
      policy.canRead,
    )
  }
  private input(watch: Watch, at: number, policy: PersonalPolicy, claims: readonly Claim[], observation: SourceSnapshot | null): WatchInput {
    return { asOf: at, observation, snooze:this.snoozes.decisionInput(watch,observation,at), ignored:this.ignoredInput(watch,observation),
      policy: policy.settings(watch), retryAfterMs: sourceRetryMs,
      claims: claims.map(c => ({ ...c, revisionRef: revisionRef(c), value: watch.predicate.kind === 'elapsed' && /^\d+$/.test(c.value) ? Number(c.value) : c.value })) }
  }
  /** Reads only recorded rule effects. Items get their effect when they are created or first shown, never from a Watch. */
  private ignoredInput(watch: Watch, observation: SourceSnapshot | null) {
    const item = watch.chatBinding?.item ?? (observation ? this.snoozes.binding(watch, observation.ref)?.id : undefined)
    const effect = item == null ? undefined : this.rules.effect(watch.owner, String(item))
    return effect && { ref: 'rule/' + effect.ruleId + '@' + effect.ruleVersion, description: effect.description }
  }
  refreshDeliveryPolicy(owner:string,policy:PersonalPolicy,at:number) {
    this.write(()=>{
      const rows=this.db.prepare(`SELECT w.id,d.id AS decision,json_extract(d.data,'$.policyVersion') AS version
        FROM watches w JOIN decisions d ON d.id=(SELECT MAX(x.id) FROM decisions x WHERE x.watch_id=w.id)
        WHERE w.owner=? AND d.generation=w.generation`).all(owner)
      for(const row of rows){
        const watch=this.watch(String(row.id))!
        if(policy.settings(watch).version!==row.version)this.signal(watch.id,'delivery-policy/'+row.decision,at)
      }
    })
  }
  async checkDigest(owner:string, id:number, policy:PersonalPolicy, now:()=>number, source?:CheckedWatchSource) {
    const decision=this.watches.byId(owner,id)
    if(!decision || decision.choice!=='digest')return
    const watch=this.watch(decision.watchId), prior=this.trace(id,owner)?.observation
    if(!watch || !prior)return
    const managed=!!(watch.chatBinding || watch.cardBinding || watch.discoveryBinding)
    if(managed && !await source?.canDeliver(watch,prior))return
    // Managed sources have just verified the original fact and its grant. Reuse its evidence ID.
    const at=now(), verified=managed ? {...prior,freshUntil:at+30_000,checkedAt:at} : null
    const valid=()=>{
      if(!this.db.prepare(`SELECT 1 FROM watches w WHERE owner=? AND id=? AND generation=?
        AND (SELECT MAX(d.id) FROM decisions d WHERE d.watch_id=w.id)=?`).get(owner,watch.id,decision.generation,id) ||
        (managed && source?.current && !source.current(watch,prior)))return false
      const time=now()
      const checked=decideWatch(watch,this.input(watch,time,policy,this.claims(watch,time,policy),
        verified ?? this.latest(watch,time)),{kind:'change',ref:decision.triggerRef,at:time})
      return checked.choice==='digest' && checked.policyVersion===decision.policyVersion &&
        isDeepStrictEqual(checked.knowledgeRefs,decision.knowledgeRefs) && isDeepStrictEqual(checked.evidenceRefs,decision.evidenceRefs)
    }
    return valid() ? {decision,valid} : undefined
  }
  async run(owner: string, at: number, policy: PersonalPolicy, now: () => number = () => at, source?: CheckedWatchSource) {
    const verifiedForDelivery = new Set<number>()
    this.activateBoundaries(owner, at)
    type ReadyJob = ReturnType<WatchRepository['ready']>[number]
    const readyJobs: Array<{ job: ReadyJob, watch: Watch }> = []
    for (const job of this.watches.ready(at)) {
      const watch = this.watch(job.watchId)
      if (watch && watch.owner === owner) readyJobs.push({ job, watch })
    }

    // Group into waves where each wave contains at most `watchReadConcurrency` distinct watches
    // (same watchId remains strictly serial; independent watches read concurrently).
    const waves: Array<Array<{ job: ReturnType<WatchRepository['ready']>[number], watch: Watch }>> = []
    for (const entry of readyJobs) {
      let placed = false
      for (const wave of waves) {
        if (wave.length < watchReadConcurrency && !wave.some(w => w.watch.id === entry.watch.id)) {
          wave.push(entry)
          placed = true
          break
        }
      }
      if (!placed) waves.push([entry])
    }

    for (const wave of waves) {
      const waveStart = at
      const fetched = await Promise.all(wave.map(async ({ job, watch }) => {
        let read: SourceSnapshot | null = null
        const managed = !!(watch.cardBinding || watch.discoveryBinding || watch.chatBinding)
        if (managed || job.kind === 'due' || job.kind === 'verify') {
          try {
            read = managed ? await source?.read(watch) ?? null : await policy.readSource(watch, waveStart)
          } catch { /* An unavailable source remains eligible for bounded retry. */ }
          const checkAt = Math.max(waveStart, now())
          if (read && (read.owner !== owner || read.project !== watch.project || read.entity !== watch.entity ||
            read.recordedAt > checkAt || read.checkedAt === null || read.checkedAt < job.at || read.checkedAt > checkAt)) {
            read = null
          }
          if (watch.chatBinding && read) {
            this.activateBoundaries(owner, checkAt)
            const proposed = decideWatch(watch, this.input(watch, checkAt, policy, this.claims(watch, checkAt, policy), read), job)
            if (proposed.choice === 'remind_owner') {
              try {
                if (await source?.canDeliver(watch, read) !== true) read = null
              } catch { read = null }
            }
          }
        }
        return { job, watch, managed, read }
      }))
      at = Math.max(at, now())
      this.activateBoundaries(owner, at)
      for (const { job, watch, managed, read } of fetched) {
        this.write(() => {
          // Re-read scoped knowledge after the asynchronous lookup. The queue generation is checked inside commit.
          const claims = this.claims(watch, at, policy)
          const observation = managed ? read : read ?? this.latest(watch, at)
          const result = this.watches.commit(job, this.input(watch, at, policy, claims, observation))
          if (!result) return
          if (read) this.persistSnapshot(read)
          if (managed && read && result.choice === 'remind_owner') {
            verifiedForDelivery.add(result.id)
          }
          // Trace the actual inputs read by the policy. A closed observation may end the Watch without consuming any claim.
          const trace: DecisionInputs = { claims: claims.filter(c => result.knowledgeRefs.includes(revisionRef(c))), observation }
          this.db.prepare('INSERT INTO decision_inputs VALUES(?,?,?)').run(result.id, owner, JSON.stringify(trace))
        })
      }
    }
    at = Math.max(at, now())
    this.activateBoundaries(owner, at)
    for (const task of this.watches.pendingOwnerNotifications()) {
      if (task.owner !== owner) continue
      const managed = this.watch(task.watchId)
      if (managed?.cardBinding || managed?.discoveryBinding || managed?.chatBinding) {
        let authorized = false
        const evidence = this.trace(task.decisionId, owner)?.observation
        if (verifiedForDelivery.has(task.decisionId) && evidence) {
          try { authorized = await source?.canDeliver(managed, evidence) === true } catch { /* Retry with a fresh source read. */ }
        }
        at = Math.max(at, now())
        this.activateBoundaries(owner, at)
        if (!authorized) {
          const retryAt = verifiedForDelivery.has(task.decisionId) ? at + sourceRetryMs : at
          if (this.watches.enqueue(managed.id, 'delivery-recheck/' + task.decisionId, at, 'change', retryAt)) this.notify()
          continue
        }
      }
      this.inbox.deliver(owner, task, at, (decision: SavedDecision) => {
        const watch = this.watch(decision.watchId)
        if (!watch || watch.owner !== owner) return false
        const observation=this.latest(watch,at)
        if (observation && source?.current && !source.current(watch,observation)) {
          this.signal(watch.id,'delivery-recheck/'+decision.id,at)
          return false
        }
        const check = decideWatch(watch, this.input(watch, at, policy, this.claims(watch, at, policy), observation),
          { kind:'change', ref:decision.triggerRef, at })
        const eligible = check.choice === 'remind_owner' && check.policyVersion === decision.policyVersion && check.reminderCycle===decision.reminderCycle &&
          isDeepStrictEqual(check.knowledgeRefs, decision.knowledgeRefs) && isDeepStrictEqual(check.evidenceRefs, decision.evidenceRefs)
        if (!eligible) this.signal(watch.id, `delivery-recheck/${decision.id}`, at)
        return eligible
      })
    }
  }
}
