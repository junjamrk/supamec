import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ClaimsStore } from '../knowledge/claims-store.ts'
import type { ProjectClaims } from '../knowledge/claims-store/project.ts'
import { type Claim } from '../knowledge/select.ts'

export interface LegacyMemoryWriterPort {
  write?(input: {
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
  listCompatMemory?(owner: string, opts?: Record<string, unknown>): unknown[]
}
import { buildCorrection, CorrectionError, revisionRef, type OwnerEdit } from '../knowledge/correction.ts'
import { DraftRepository } from '../intents/drafts.ts'
import { OwnerInbox } from '../notifications/inbox.ts'
import { WatchRepository, type SavedDecision } from '../watch/repository.ts'
import { Snoozes } from '../storage/snoozes.ts'
import { IgnoreRules } from '../rules/ignore-rules.ts'
import { personalMigrations } from '../storage/migrations/index.ts'
import { decideWatch, type Watch, type WatchInput, type SourceSnapshot } from '../watch/decide.ts'

export { personalMigrations }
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
  readonly knowledge: ProjectClaims
  readonly watches: WatchRepository
  readonly drafts: DraftRepository
  readonly snoozes: Snoozes
  readonly rules: IgnoreRules
  readonly inbox: OwnerInbox
  private listeners = new Set<() => void>()
  private conflictListener?: (event: KnowledgeConflictEvent) => void
  private db: DatabaseSync
  private legacyKnowledgeWritesRetired = false
  /** `claims` is the Store's shared instance; the standalone default is for tools and tests. */
  constructor(db: DatabaseSync, claims: ClaimsStore = ClaimsStore.open(db)) {
    this.db = db
    this.snoozes = new Snoozes(db)
    this.rules = new IgnoreRules(db)
    this.knowledge = claims.projectClaims
    this.watches = new WatchRepository(db)
    this.inbox = new OwnerInbox(db)
    this.drafts = new DraftRepository(db)
  }
  private hasTable(name: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=? LIMIT 1").get(name))
  }
  attachMemoryRouter(router: LegacyMemoryWriterPort | null, options: { retireLegacyKnowledgeWrites?: boolean } = {}) {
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
    const conflict = this.knowledge.detectConflict({ owner, reader: owner, project, subject, asOf: at, validAt })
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
        const previous = this.knowledge.select({...scope, validAt:boundary-1}).map(revisionRef)
        const active = this.knowledge.select(scope).map(revisionRef)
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
  private claims(watch: Watch, at: number, policy: PersonalPolicy) {
    if (!policy.knowledgeEnabled) return []
    return this.knowledge.select(
      { owner: watch.owner, reader: watch.owner, project: watch.project, subject: watch.subject, validAt: at, asOf: at },
      policy.canRead,
    )
  }
  private input(watch: Watch, at: number, policy: PersonalPolicy, claims: readonly Claim[], observation: SourceSnapshot | null): WatchInput {
    const settings = policy.settings(watch)
    let openLoop: WatchInput['openLoop'] = null
    if (this.hasTable('open_loops') && this.db.prepare('PRAGMA table_info(open_loops)').all().some(r => String(r.name) === 'sla_due_at')) {
      const row = this.db.prepare(`SELECT state, direction, due_at, sla_due_at, assignee FROM open_loops WHERE owner = ? AND origin_source <> 'responsibility' AND (origin_id = ? OR entity_key = ? OR stream = ?) ORDER BY updated_at DESC LIMIT 1`)
        .get(watch.owner, watch.id, watch.entity, watch.goalRef) as Record<string, unknown> | undefined
      if (row) openLoop = { state: String(row.state), direction: String(row.direction), dueAt: row.due_at == null ? null : Number(row.due_at), slaDueAt: row.sla_due_at == null ? null : Number(row.sla_due_at), assignee: row.assignee == null ? null : String(row.assignee) }
    }
    let defaultSlaMs: number | undefined
    if (this.hasTable('policy_dials')) {
      const field = openLoop?.direction === 'i_owe' || openLoop?.state === 'pending_me' ? 'pending_me_sla_ms' : 'waiting_other_sla_ms'
      const dial = this.db.prepare("SELECT value_json FROM policy_dials WHERE owner = ? AND scope_key = 'sla_defaults' AND field = ?").get(watch.owner, field) as { value_json?: string } | undefined
      if (dial?.value_json) { try { const v = Number(JSON.parse(dial.value_json)); if (Number.isFinite(v) && v > 0) defaultSlaMs = v } catch {} }
    }
    const hasRevokedDoc = claims.length === 0 && this.hasTable('project_documents') && Boolean(
      this.db.prepare('SELECT 1 FROM project_documents WHERE owner = ? AND readable = 0 LIMIT 1').get(watch.owner),
    )
    return { asOf: at, observation: observation && this.matterClosed(watch, observation) ? { ...observation, closed: true } : observation, snooze:this.snoozes.decisionInput(watch,observation,at), ignored:this.ignoredInput(watch,observation),
      openLoop, ...(defaultSlaMs !== undefined ? { defaultSlaMs } : {}),
      policy: { ...settings, requireAgreement: !policy.knowledgeEnabled || hasRevokedDoc }, retryAfterMs: sourceRetryMs,
      claims: claims.map(c => ({ ...c, revisionRef: revisionRef(c), value: watch.predicate.kind === 'elapsed' && /^\d+$/.test(c.value) ? Number(c.value) : c.value })) }
  }
  private itemOf(watch: Watch, observation: SourceSnapshot | null) {
    return watch.chatBinding?.item ?? (observation ? this.snoozes.binding(watch, observation.ref)?.id : undefined)
  }
  /** A reminder belongs to a matter and ends with it, also when something other than its own source closed it. */
  private matterClosed(watch: Watch, observation: SourceSnapshot) {
    const item = this.itemOf(watch, observation)
    return item != null && !!this.db.prepare(`SELECT 1 FROM matters WHERE owner=? AND matter_id=?
      AND status IN ('resolved','cancelled')`).get(watch.owner, String(item))
  }
  /** Reads only recorded rule effects. Items get their effect when they are created or first shown, never from a Watch. */
  private ignoredInput(watch: Watch, observation: SourceSnapshot | null) {
    const item = this.itemOf(watch, observation)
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
