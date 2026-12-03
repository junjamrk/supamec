import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { knowledgeMigration, KnowledgeRepository } from './knowledge/repository.ts'
import type { Claim } from './knowledge/select.ts'
import { DraftRepository, intentMigration } from './intents/drafts.ts'
import { notificationMigration, OwnerInbox } from './notifications/inbox.ts'
import { watchMigration, WatchRepository, type SavedDecision } from './watch/repository.ts'
import type { Watch, WatchInput, SourceSnapshot } from './watch/decide.ts'

export const personalMigrations = [intentMigration, notificationMigration, knowledgeMigration, watchMigration, {
  id: '009-watch-inputs', dependsOn: [knowledgeMigration.id, watchMigration.id], sql: `
    CREATE TABLE watch_observations(owner TEXT NOT NULL,project TEXT NOT NULL,entity TEXT NOT NULL,ref TEXT NOT NULL,
      observed_at INTEGER NOT NULL,recorded_at INTEGER NOT NULL,data TEXT NOT NULL, PRIMARY KEY(owner,project,entity,ref,recorded_at));
    CREATE INDEX watch_observation_time ON watch_observations(owner,project,entity,observed_at DESC,recorded_at DESC);
    CREATE TABLE decision_inputs(decision_id INTEGER PRIMARY KEY REFERENCES decisions(id),owner TEXT NOT NULL,data TEXT NOT NULL);`,
}]
export interface PersonalPolicy {
  knowledgeEnabled: boolean
  settings(watch: Watch): WatchInput['policy']
  canRead(claim: Claim): boolean
  readSource(watch: Watch, at: number): Promise<SourceSnapshot | null>
}
export interface DecisionInputs { claims: readonly Claim[], observation: SourceSnapshot | null }
const revisionRef = (claim: Claim) => `${claim.id}@${claim.revision}`

/** Coordinates the host-verified personal sources in the same transaction domain as the archive. */
export class PersonalAgent {
  readonly knowledge: KnowledgeRepository
  readonly watches: WatchRepository
  readonly drafts: DraftRepository
  readonly inbox: OwnerInbox
  private db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
    this.knowledge = new KnowledgeRepository(db)
    this.watches = new WatchRepository(db)
    this.inbox = new OwnerInbox(db)
    this.drafts = new DraftRepository(db)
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
  signal(watchId: string, ref: string, at: number) { return this.watches.enqueue(watchId, ref, at) }
  remember(input: Omit<Claim,'recordedAt'>, at: number) {
    return this.write(() => {
      const saved = this.knowledge.append(input, at)
      if (saved.added && saved.claim.status !== 'candidate') {
        if (saved.claim.supersedes !== null) this.drafts.invalidateKnowledge(input.owner, input.project, `${input.id}@${saved.claim.supersedes}`, at)
        for (const id of this.watches.affected(input.owner, input.project, 'subject', input.subject)) {
          this.watches.enqueue(id, revisionRef(saved.claim), at, 'correction')
        }
      }
      return saved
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
      for (const id of this.watches.affected(snapshot.owner,snapshot.project,'entity',snapshot.entity)) this.signal(id,snapshot.ref,snapshot.recordedAt)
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
    return this.knowledge.select({ owner: watch.owner, reader: watch.owner, project: watch.project, subject: watch.subject, validAt: at, asOf: at })
      .filter(claim => policy.canRead(claim))
  }
  async run(owner: string, at: number, policy: PersonalPolicy) {
    for (const job of this.watches.ready(at)) {
      const watch = this.watch(job.watchId)
      if (!watch || watch.owner !== owner) continue
      let read: SourceSnapshot | null = null
      if (job.kind === 'due' || job.kind === 'verify') {
        try { read = await policy.readSource(watch, at) } catch { /* An unavailable source remains eligible for bounded retry. */ }
        if (read && (read.owner !== owner || read.project !== watch.project || read.entity !== watch.entity ||
          read.recordedAt > at || read.checkedAt !== at)) read = null
      }
      this.write(() => {
        // Re-read scoped knowledge after the asynchronous lookup. The queue generation is checked inside commit.
        const claims = this.claims(watch, at, policy)
        const observation = read ?? this.latest(watch, at)
        const result = this.watches.commit(job, { asOf: at, observation, policy: policy.settings(watch), retryAfterMs: 300_000,
          claims: claims.map(c => ({...c, revisionRef:revisionRef(c), value:watch.predicate.kind === 'elapsed' && /^\d+$/.test(c.value) ? Number(c.value) : c.value})) })
        if (!result) return
        if (read) this.persistSnapshot(read)
        // Trace the actual inputs read by the policy. A closed observation may end the Watch without consuming any claim.
        const trace: DecisionInputs = { claims: claims.filter(c => result.knowledgeRefs.includes(revisionRef(c))), observation }
        this.db.prepare('INSERT INTO decision_inputs VALUES(?,?,?)').run(result.id,owner,JSON.stringify(trace))
      })
    }
    for (const task of this.watches.pendingOwnerNotifications()) {
      if (task.owner !== owner) continue
      this.inbox.deliver(owner, task, at, (decision: SavedDecision) => {
        const watch = this.watch(decision.watchId)
        if (!watch || watch.owner !== owner) return false
        const settings = policy.settings(watch)
        if (!settings.privateEnabled || settings.digestOnly || (settings.quietUntil !== undefined && settings.quietUntil > at) || settings.version !== decision.policyVersion) return false
        const visible = this.claims(watch,at,policy).map(revisionRef)
        return decision.knowledgeRefs.length > 0 && decision.knowledgeRefs.every(id => visible.includes(id))
      })
    }
  }
}
