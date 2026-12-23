import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  normalizeTaintTags,
  orchestrationMessageKindSchema,
  type BoardMessage,
  type BoardMessageAck,
  type HarnessTrustTag,
} from '../schema.ts'
import {
  parseJsonSafe,
  parseStringArray,
  withSavepoint,
  type PostBoardMessageInput,
  type WakeupQueueItem,
} from './types.ts'

export function mapBoardMessage(row: Record<string, unknown>, sessionScoped = false): BoardMessage {
  let ackedAt: number | null = row.acked_at == null ? null : Number(row.acked_at)
  if (sessionScoped) {
    if (row.session_acked_at != null) {
      ackedAt = Number(row.session_acked_at)
    } else if (row.to_session_id == null) {
      ackedAt = null
    }
  }
  return {
    msgId: String(row.msg_id),
    runId: String(row.run_id),
    fromSessionId: String(row.from_session_id),
    toSessionId: row.to_session_id == null ? null : String(row.to_session_id),
    topic: String(row.topic),
    body: String(row.body),
    trustTag: String(row.trust_tag) as HarnessTrustTag,
    taintTags: parseStringArray(row.taint_tags_json),
    deliveredAt: row.delivered_at == null ? null : Number(row.delivered_at),
    ackedAt,
    createdAt: Number(row.created_at),
  }
}

export class BoardAndWakeupsStore {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  // ---- Board Messages ----

  postBoardMessage(input: PostBoardMessageInput): BoardMessage {
    const now = input.nowMs ?? Date.now()
    const msgId = input.msgId?.trim() || `msg_${randomUUID()}`
    const taintTags = normalizeTaintTags(input.taintTags)
    const trustTag: HarnessTrustTag = input.trustTag ?? 'agent_dreamed'
    const topic = input.topic?.trim() || input.kind || 'general'
    const kind = input.kind === undefined ? null : orchestrationMessageKindSchema.parse(input.kind)

    const result = this.db.prepare(`
      INSERT INTO board_messages (
        msg_id, run_id, from_session_id, to_session_id, topic, body,
        trust_tag, taint_tags_json, delivered_at, acked_at, created_at, orchestration_kind
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?
      WHERE EXISTS (SELECT 1 FROM sessions WHERE session_id = ? AND run_id = ?)
        AND (? IS NULL OR EXISTS (SELECT 1 FROM sessions WHERE session_id = ? AND run_id = ?))
    `).run(
      msgId,
      input.runId,
      input.fromSessionId,
      input.toSessionId ?? null,
      topic,
      input.body,
      trustTag,
      JSON.stringify(taintTags),
      now,
      now,
      kind,
      input.fromSessionId, input.runId,
      input.toSessionId ?? null, input.toSessionId ?? null, input.runId,
    )
    if (!result.changes) throw new Error('Board sessions must belong to the same run')
    return this.getBoardMessage(msgId)!
  }

  getBoardMessage(msgId: string): BoardMessage | null {
    const row = this.db.prepare('SELECT * FROM board_messages WHERE msg_id = ?').get(msgId)
    return row ? mapBoardMessage(row) : null
  }

  readBoardMessages(
    runId: string,
    opts: {
      forSessionId?: string
      topic?: string
      sinceMs?: number
      unackedOnly?: boolean
      limit?: number
    } = {},
  ): BoardMessage[] {
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)))
    if (opts.forSessionId !== undefined) {
      if (!this.db.prepare('SELECT 1 FROM sessions WHERE session_id = ? AND run_id = ?').get(opts.forSessionId, runId)) return []
      const rows = this.db.prepare(`
        SELECT bm.*, ack.acked_at AS session_acked_at
        FROM board_messages bm
        LEFT JOIN board_message_acks ack
          ON ack.msg_id = bm.msg_id AND ack.session_id = ?
        WHERE bm.run_id = ?
          AND (bm.to_session_id IS NULL OR bm.to_session_id = ?)
          AND (? IS NULL OR bm.topic = ?)
          AND (? IS NULL OR bm.created_at >= ?)
          AND (? = 0 OR (ack.acked_at IS NULL AND (bm.to_session_id IS NULL OR bm.acked_at IS NULL)))
        ORDER BY bm.created_at ASC, bm.msg_id ASC
        LIMIT ?
      `).all(
        opts.forSessionId,
        runId,
        opts.forSessionId,
        opts.topic ?? null,
        opts.topic ?? null,
        opts.sinceMs ?? null,
        opts.sinceMs ?? null,
        opts.unackedOnly ? 1 : 0,
        limit,
      )
      return rows.map((r) => mapBoardMessage(r, true))
    }
    const rows = this.db.prepare(`
      SELECT * FROM board_messages
      WHERE run_id = ?
        AND (? IS NULL OR topic = ?)
        AND (? IS NULL OR created_at >= ?)
        AND (? = 0 OR acked_at IS NULL)
      ORDER BY created_at ASC, msg_id ASC
      LIMIT ?
    `).all(
      runId,
      opts.topic ?? null,
      opts.topic ?? null,
      opts.sinceMs ?? null,
      opts.sinceMs ?? null,
      opts.unackedOnly ? 1 : 0,
      limit,
    )
    return rows.map((r) => mapBoardMessage(r))
  }

  ackBoardMessage(msgId: string, sessionIdOrNowMs?: string | number, nowMs?: number): BoardMessage | null {
    if (typeof sessionIdOrNowMs === 'string') {
      const sessionId = sessionIdOrNowMs
      const ts = nowMs ?? Date.now()
      const msg = this.getBoardMessage(msgId)
      if (!msg || (msg.toSessionId !== null && msg.toSessionId !== sessionId)) return null
      if (!this.db.prepare('SELECT 1 FROM sessions WHERE session_id = ? AND run_id = ?').get(sessionId, msg.runId)) return null
      this.db.prepare(`
        INSERT OR IGNORE INTO board_message_acks (msg_id, session_id, acked_at)
        VALUES (?, ?, ?)
      `).run(msgId, sessionId, ts)
      if (msg.toSessionId === sessionId) {
        this.db.prepare('UPDATE board_messages SET acked_at = COALESCE(acked_at, ?) WHERE msg_id = ?').run(ts, msgId)
      }
      const row = this.db.prepare(`
        SELECT bm.*, ack.acked_at AS session_acked_at
        FROM board_messages bm
        LEFT JOIN board_message_acks ack
          ON ack.msg_id = bm.msg_id AND ack.session_id = ?
        WHERE bm.msg_id = ?
      `).get(sessionId, msgId)
      return row ? mapBoardMessage(row, true) : null
    }
    const ts = sessionIdOrNowMs ?? Date.now()
    this.db.prepare('UPDATE board_messages SET acked_at = COALESCE(acked_at, ?) WHERE msg_id = ?').run(ts, msgId)
    return this.getBoardMessage(msgId)
  }

  listBoardMessageAcks(msgId: string): BoardMessageAck[] {
    const rows = this.db.prepare(`
      SELECT msg_id, session_id, acked_at
      FROM board_message_acks
      WHERE msg_id = ?
      ORDER BY acked_at ASC, session_id ASC
    `).all(msgId)
    return rows.map((r) => ({
      msgId: String(r.msg_id),
      sessionId: String(r.session_id),
      ackedAt: Number(r.acked_at),
    }))
  }

  // ---- Durable Wakeup Queue (MailboxRouter) ----

  enqueueWakeup(input: {
    id?: string
    targetSessionId: string
    priority?: number
    sourceSessionId?: string | null
    kind: string
    payload?: Record<string, unknown>
    dedupeKey?: string | null
    nowMs?: number
  }): WakeupQueueItem {
    const id = input.id?.trim() || `wu_${randomUUID()}`
    const createdAt = input.nowMs ?? Date.now()
    this.db.prepare(`
      INSERT INTO wakeup_queue (
        id, target_session_id, priority, source_session_id, kind, payload_json, dedupe_key, created_at, delivered_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(
      id,
      input.targetSessionId,
      Math.floor(input.priority ?? 0),
      input.sourceSessionId ?? null,
      input.kind,
      JSON.stringify(input.payload ?? {}),
      input.dedupeKey ?? null,
      createdAt,
    )
    const row = this.db.prepare('SELECT * FROM wakeup_queue WHERE id = ?').get(id)!
    return this.mapWakeupQueueItem(row)
  }

  pendingWakeupTargets(): string[] {
    return this.db.prepare('SELECT DISTINCT target_session_id FROM wakeup_queue WHERE delivered_at IS NULL')
      .all().map(row => String(row.target_session_id))
  }

  claimWakeupBatch(target: string, include: (item: WakeupQueueItem) => boolean): WakeupQueueItem[] {
    return withSavepoint(this.db, () => {
      const saved = this.db.prepare('SELECT ids FROM wakeup_batches WHERE target=?').get(target)
      if (saved) {
        const rows = this.db.prepare(`SELECT * FROM wakeup_queue WHERE target_session_id=? AND delivered_at IS NULL
          AND id IN (SELECT value FROM json_each(?)) ORDER BY priority DESC, created_at, id`).all(target, String(saved.ids))
        if (rows.length) {
          // The batch was put together earlier; what the target is doing may have changed since.
          const items = rows.map(row => this.mapWakeupQueueItem(row))
          return items.every(include) ? items : []
        }
        this.db.prepare('DELETE FROM wakeup_batches WHERE target=?').run(target)
      }
      const items = this.listPendingWakeups(target).filter(include)
      if (items.length) this.db.prepare('INSERT INTO wakeup_batches(target,ids) VALUES(?,?)')
        .run(target, JSON.stringify(items.map(item => item.id)))
      return items
    })
  }

  listPendingWakeups(targetSessionId?: string, opts: { limit?: number } = {}): WakeupQueueItem[] {
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)))
    const rows = this.db.prepare(`
      SELECT * FROM wakeup_queue
      WHERE delivered_at IS NULL
        AND (? IS NULL OR target_session_id = ?)
      ORDER BY priority DESC, created_at ASC, id ASC
      LIMIT ?
    `).all(targetSessionId ?? null, targetSessionId ?? null, limit)
    return rows.map((r) => this.mapWakeupQueueItem(r))
  }

  markWakeupsDelivered(ids: readonly string[], nowMs = Date.now()): number {
    if (ids.length === 0) return 0
    return withSavepoint(this.db, () => {
      const stmt = this.db.prepare('UPDATE wakeup_queue SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL')
      let count = 0
      for (const id of ids) {
        count += Number(stmt.run(nowMs, id).changes)
      }
      return count
    })
  }

  private mapWakeupQueueItem(row: Record<string, unknown>): WakeupQueueItem {
    const parsedPayload = parseJsonSafe(row.payload_json)
    return {
      id: String(row.id),
      targetSessionId: String(row.target_session_id),
      priority: Number(row.priority),
      sourceSessionId: row.source_session_id == null ? null : String(row.source_session_id),
      kind: String(row.kind),
      payload: parsedPayload && typeof parsedPayload === 'object' && !Array.isArray(parsedPayload)
        ? (parsedPayload as Record<string, unknown>)
        : {},
      dedupeKey: row.dedupe_key == null ? null : String(row.dedupe_key),
      createdAt: Number(row.created_at),
      deliveredAt: row.delivered_at == null ? null : Number(row.delivered_at),
    }
  }
}
