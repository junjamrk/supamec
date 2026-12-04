import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { WatchRepository, type PendingNotification, type SavedDecision } from '../watch/repository.ts'

export const notificationMigration = {
  id: '006-notifications', dependsOn: ['001-core'], sql: `
    CREATE TABLE push_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, owner TEXT NOT NULL,
      decision_id INTEGER NOT NULL, dedupe_key TEXT NOT NULL, data TEXT NOT NULL,
      UNIQUE(owner,dedupe_key), UNIQUE(owner,decision_id)
    );
    CREATE INDEX push_log_owner_cursor ON push_log(owner,seq);
  `,
}

export interface OwnerNotification {
  id: string
  owner: string
  watchId: string
  decisionId: number
  obligationId: string | null
  generation: number
  project: string
  channel: 'private-inbox'
  level: 'watch'
  dedupeKey: string
  deliveredAt: number
  evidenceRefs: string[]
  knowledgeRefs: string[]
  reason: string
}

export class OwnerInbox {
  private db: DatabaseSync
  private watches: WatchRepository
  constructor(db: DatabaseSync) { this.db = db; this.watches = new WatchRepository(db) }

  /**
   * The host supplies the authenticated owner and a synchronous, read-only check of current
   * source visibility, audience and notification policy using this same transaction.
   * A false result leaves the task available for a later reevaluation.
   */
  deliver(owner: string, task: PendingNotification, deliveredAt: number,
    eligible: (decision: SavedDecision) => boolean): OwnerNotification | null {
    if (!owner || task.owner !== owner) return null
    if (!Number.isSafeInteger(deliveredAt)) throw Error('Invalid delivery clock')
    const outer = this.db.isTransaction
    this.db.exec(outer ? 'SAVEPOINT deliver_owner_notification' : 'BEGIN IMMEDIATE')
    try {
      const result = this.deliverPending(owner, task, deliveredAt, eligible)
      this.db.exec(outer ? 'RELEASE deliver_owner_notification' : 'COMMIT')
      return result
    } catch (error) {
      this.db.exec(outer ? 'ROLLBACK TO deliver_owner_notification; RELEASE deliver_owner_notification' : 'ROLLBACK')
      throw error
    }
  }

  private deliverPending(owner: string, task: PendingNotification, deliveredAt: number,
    eligible: (decision: SavedDecision) => boolean): OwnerNotification | null {
    const decision = this.watches.decisionAt(task.watchId, deliveredAt)
    if (!decision || decision.id !== task.decisionId || decision.generation !== task.generation ||
        decision.owner !== owner || decision.choice !== 'remind_owner') return null

    // Preserve existing receipt IDs. A timed owner snooze can start a new occurrence.
    const channel = 'private-inbox'
    const digest = createHash('sha256').update(JSON.stringify([owner, task.watchId, channel,...(decision.reminderCycle?[decision.reminderCycle]:[])])).digest('hex')
    const dedupeKey = 'watch/' + digest
    const id = 'notice/' + digest
    if (eligible(decision) !== true || !this.watches.recordOwnerReceipt(task, id)) return null
    const notice: OwnerNotification = {
      id, owner, watchId: task.watchId, decisionId: decision.id, obligationId: task.obligationId ?? null,
      generation: decision.generation, project: decision.project, channel, level: 'watch', dedupeKey,
      deliveredAt, evidenceRefs: decision.evidenceRefs, knowledgeRefs: decision.knowledgeRefs, reason: decision.reason,
    }
    this.db.prepare('INSERT INTO push_log(id,owner,decision_id,dedupe_key,data) VALUES (?,?,?,?,?)')
      .run(id, owner, decision.id, dedupeKey, JSON.stringify(notice))
    return notice
  }

  latestID(owner: string): string | undefined {
    const row = this.db.prepare('SELECT id FROM push_log WHERE owner=? ORDER BY seq DESC LIMIT 1').get(owner)
    return row ? String(row.id) : undefined
  }

  find(owner: string, id: string): OwnerNotification | undefined {
    const row = this.db.prepare('SELECT data FROM push_log WHERE owner=? AND id=?').get(owner, id)
    return row ? JSON.parse(String(row.data)) as OwnerNotification : undefined
  }

  // Public cursors are stable IDs. Private sequence numbers order committed insertions even
  // when two notices share a timestamp. A cursor from another inbox cannot advance this one.
  page(owner: string, after: string | null = null, limit = 50): {
    items: OwnerNotification[], nextCursor: string | null, hasMore: boolean
  } {
    if (!owner || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw Error('Invalid owner or notification page size')
    let seq = 0
    if (after !== null) {
      const cursor = this.db.prepare('SELECT seq FROM push_log WHERE owner=? AND id=?').get(owner, after)
      if (!cursor) throw Error('Unknown notification cursor in this inbox')
      seq = Number(cursor.seq)
    }
    const rows = this.db.prepare('SELECT data FROM push_log WHERE owner=? AND seq>? ORDER BY seq LIMIT ?').all(owner, seq, limit + 1)
    const items = rows.slice(0, limit).map(row => JSON.parse(String(row.data)) as OwnerNotification)
    return { items, nextCursor: items.at(-1)?.id ?? after, hasMore: rows.length > limit }
  }
}
