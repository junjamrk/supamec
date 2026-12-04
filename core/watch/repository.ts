import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { decideWatch, type Trigger, type Watch, type WatchDecision, type WatchInput } from './decide.ts'

export const watchMigration = {
  id: '009-watch', dependsOn: ['008-knowledge'], sql: `
    CREATE TABLE watches (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, project TEXT NOT NULL, data TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0, changed_at INTEGER
    );
    CREATE TABLE watch_dependencies (
      watch_id TEXT NOT NULL REFERENCES watches(id), owner TEXT NOT NULL, project TEXT NOT NULL,
      kind TEXT NOT NULL, ref TEXT NOT NULL, PRIMARY KEY(watch_id,kind,ref)
    );
    CREATE INDEX watch_by_dependency ON watch_dependencies(owner,project,kind,ref);
    CREATE TABLE wake_jobs (
      id INTEGER PRIMARY KEY, watch_id TEXT NOT NULL REFERENCES watches(id), generation INTEGER NOT NULL,
      kind TEXT NOT NULL, trigger_ref TEXT NOT NULL, run_at INTEGER NOT NULL, queued_at INTEGER NOT NULL, finished_at INTEGER,
      status TEXT NOT NULL, UNIQUE(watch_id,kind,trigger_ref)
    );
    CREATE INDEX wake_jobs_due ON wake_jobs(status,run_at);
    CREATE TABLE decisions (
      id INTEGER PRIMARY KEY, watch_id TEXT NOT NULL REFERENCES watches(id), job_id INTEGER NOT NULL UNIQUE REFERENCES wake_jobs(id),
      generation INTEGER NOT NULL, as_of INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE INDEX decisions_by_watch ON decisions(watch_id,as_of,id);
    CREATE TABLE watch_owner_outputs (
      decision_id INTEGER PRIMARY KEY REFERENCES decisions(id), watch_id TEXT NOT NULL REFERENCES watches(id),
      generation INTEGER NOT NULL, status TEXT NOT NULL, receipt TEXT
    );
    CREATE UNIQUE INDEX watch_owner_once ON watch_owner_outputs(watch_id) WHERE status IN ('pending','delivered');
  `,
}
export interface WakeJob extends Trigger { id: number, watchId: string, generation: number }
export interface SavedDecision extends WatchDecision { id: number, generation: number }
export interface PendingNotification { obligationId?: string, decisionId: number, watchId: string, generation: number, owner: string }

export class WatchRepository {
  private db: DatabaseSync
  constructor(db: DatabaseSync) { this.db = db }
  private write<T>(action: () => T): T {
    this.db.exec('SAVEPOINT update_watch')
    try {
      const result = action()
      this.db.exec('RELEASE update_watch')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK TO update_watch; RELEASE update_watch')
      throw error
    }
  }

  create(watch: Watch): void {
    this.write(() => {
      const insert = this.db.prepare('INSERT INTO watches(id,owner,project,data) VALUES (?,?,?,?) ON CONFLICT(id) DO NOTHING')
      if (!insert.run(watch.id, watch.owner, watch.project, JSON.stringify(watch)).changes) {
        const existing = this.db.prepare('SELECT data FROM watches WHERE id=?').get(watch.id)!
        if (!isDeepStrictEqual(watch, JSON.parse(String(existing.data)))) throw Error('Watch id already identifies a different goal')
        return
      }
      const dep = this.db.prepare('INSERT INTO watch_dependencies(watch_id,owner,project,kind,ref) VALUES (?,?,?,?,?)')
      dep.run(watch.id, watch.owner, watch.project, 'entity', watch.entity)
      dep.run(watch.id, watch.owner, watch.project, 'subject', watch.subject)
    })
  }

  affected(owner: string, project: string, kind: 'entity' | 'subject', ref: string): string[] {
    return this.db.prepare('SELECT watch_id FROM watch_dependencies WHERE owner=? AND project=? AND kind=? AND ref=? ORDER BY watch_id')
      .all(owner, project, kind, ref).map(row => String(row.watch_id))
  }

  // Call in the same outer transaction as recording a source event or a knowledge correction.
  // at is the host receipt clock. Historical event timestamps belong to evidence, never the live queue.
  enqueue(watchId: string, ref: string, at: number, kind: 'change' | 'correction' = 'change', runAt = at): boolean {
    if (!ref || !Number.isSafeInteger(at) || !Number.isSafeInteger(runAt) || runAt < at) throw Error('Invalid trigger')
    return this.write(() => {
      const job = this.db.prepare(`INSERT INTO wake_jobs(watch_id,generation,kind,trigger_ref,run_at,queued_at,status)
        VALUES (?,0,?,?,?,?,'pending') ON CONFLICT(watch_id,kind,trigger_ref) DO NOTHING`).run(watchId, kind, ref, runAt, at)
      if (!job.changes) return false
      const watch = this.db.prepare(`UPDATE watches SET generation=generation+1,changed_at=? WHERE id=?
        AND (changed_at IS NULL OR changed_at<=?) RETURNING generation`).get(at, watchId, at)
      if (!watch) throw Error('Trigger arrived before the current host receipt time')
      this.db.prepare('UPDATE wake_jobs SET generation=? WHERE id=?').run(watch.generation!, job.lastInsertRowid)
      this.db.prepare("UPDATE wake_jobs SET status='obsolete',finished_at=? WHERE watch_id=? AND status='pending' AND id!=?").run(at, watchId, job.lastInsertRowid)
      this.db.prepare("UPDATE watch_owner_outputs SET status='obsolete' WHERE watch_id=? AND status='pending'").run(watchId)
      return true
    })
  }

  // Pure enumeration. Two workers may read the same job, but only one can commit.
  ready(asOf: number): WakeJob[] {
    return this.db.prepare(`SELECT id,watch_id,generation,kind,trigger_ref,run_at FROM wake_jobs
      WHERE status='pending' AND run_at<=? ORDER BY run_at,id`).all(asOf).map(row => ({
        id: Number(row.id), watchId: String(row.watch_id), generation: Number(row.generation),
        kind: String(row.kind) as WakeJob['kind'], ref: String(row.trigger_ref), at: Number(row.run_at),
      }))
  }

  commit(job: WakeJob, input: WatchInput): SavedDecision | null {
    return this.write(() => {
      const won = this.db.prepare(`UPDATE wake_jobs SET status='committed',finished_at=?
        WHERE id=? AND watch_id=? AND generation=? AND kind=? AND trigger_ref=? AND run_at=? AND run_at<=? AND status='pending'
          AND EXISTS(SELECT 1 FROM watches WHERE id=? AND generation=?)
        RETURNING id`).get(input.asOf, job.id, job.watchId, job.generation, job.kind, job.ref, job.at, input.asOf, job.watchId, job.generation)
      if (!won) return null
      const watch = JSON.parse(String(this.db.prepare('SELECT data FROM watches WHERE id=?').get(job.watchId)!.data)) as Watch
      const result = decideWatch(watch, input, job)
      this.db.prepare('UPDATE watches SET changed_at=? WHERE id=?').run(input.asOf, job.watchId)
      if (result.choice==='remind_owner') {
        const cycle=result.reminderCycle ?? ''
        const prior=this.db.prepare(`SELECT 1 FROM watch_owner_outputs o JOIN decisions d ON d.id=o.decision_id
          WHERE o.watch_id=? AND o.status IN ('delivered','prior-delivery') AND (?='' OR json_extract(d.data,'$.reminderCycle')=?)`)
          .get(job.watchId,cycle,cycle)
        if(prior) {
          result.choice='silent'
          result.reason='此项本人关注已有送达回执。'
        } else if(cycle) {
          // An explicit owner request creates one new delivery occurrence. Keep the earlier receipt and decision.
          this.db.prepare("UPDATE watch_owner_outputs SET status='prior-delivery' WHERE watch_id=? AND status='delivered'").run(job.watchId)
        }
      }
      const id = Number(this.db.prepare('INSERT INTO decisions(watch_id,job_id,generation,as_of,data) VALUES (?,?,?,?,?)')
        .run(job.watchId, job.id, job.generation, input.asOf, JSON.stringify(result)).lastInsertRowid)
      if (result.nextCheckAt !== null) {
        const kind = result.choice === 'verify' ? 'verify' : 'due'
        this.db.prepare(`INSERT INTO wake_jobs(watch_id,generation,kind,trigger_ref,run_at,queued_at,status)
          VALUES (?,?,?,?,?,?,'pending')`).run(job.watchId, job.generation, kind, 'decision/' + id, result.nextCheckAt, input.asOf)
      }
      if (result.choice === 'remind_owner') {
        this.db.prepare(`INSERT INTO watch_owner_outputs(decision_id,watch_id,generation,status) VALUES (?,?,?,'pending')`)
          .run(id, job.watchId, job.generation)
      }
      return { ...result, id, generation: job.generation }
    })
  }

  byId(owner: string, id: number): SavedDecision | null {
    if (!Number.isSafeInteger(id)) return null
    const row = this.db.prepare(`SELECT d.id,d.generation,d.data FROM decisions d JOIN watches w ON d.watch_id=w.id
      WHERE d.id=? AND w.owner=?`).get(id,owner)
    return row ? { ...JSON.parse(String(row.data)) as WatchDecision, id:Number(row.id), generation:Number(row.generation) } : null
  }

  decisionAt(watchId: string, asOf: number): SavedDecision | null {
    const row = this.db.prepare('SELECT id,generation,data FROM decisions WHERE watch_id=? AND as_of<=? ORDER BY as_of DESC,id DESC LIMIT 1').get(watchId, asOf)
    return row ? { ...JSON.parse(String(row.data)) as WatchDecision, id: Number(row.id), generation: Number(row.generation) } : null
  }

  // Reconstruct the actual timer that existed at a prior cut, including jobs later canceled or consumed.
  nextCheckAt(watchId: string, asOf: number): number | null {
    const row = this.db.prepare(`SELECT MIN(run_at) AS next FROM wake_jobs WHERE watch_id=? AND kind IN ('verify','due')
      AND queued_at<=? AND (finished_at IS NULL OR finished_at>?)`).get(watchId, asOf, asOf)
    return row?.next == null ? null : Number(row.next)
  }

  pendingOwnerNotifications(): PendingNotification[] {
    return this.db.prepare(`SELECT o.decision_id,o.watch_id,o.generation,w.owner,json_extract(w.data,'$.chatBinding.item') AS item FROM watch_owner_outputs o
      JOIN watches w ON w.id=o.watch_id AND w.generation=o.generation WHERE o.status='pending' ORDER BY o.decision_id`).all()
      .map(row => ({ ...(row.item!=null && {obligationId:String(row.item)}), decisionId: Number(row.decision_id), watchId: String(row.watch_id), generation: Number(row.generation), owner: String(row.owner) }))
  }

  // For E2 to commit with its durable personal-inbox insertion and idempotency receipt.
  // This method has no transport. Outside this local transaction a delivery needs E2 reconciliation.
  recordOwnerReceipt(notification: PendingNotification, receipt: string): boolean {
    if (!receipt.trim()) throw Error('Missing personal-inbox receipt')
    return Boolean(this.db.prepare(`UPDATE watch_owner_outputs SET status='delivered',receipt=?
      WHERE decision_id=? AND watch_id=? AND generation=? AND status='pending'
      AND EXISTS(SELECT 1 FROM watches WHERE id=? AND generation=? AND owner=?)`)
      .run(receipt, notification.decisionId, notification.watchId, notification.generation,
        notification.watchId, notification.generation, notification.owner).changes)
  }
}
