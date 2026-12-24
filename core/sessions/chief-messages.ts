import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { appPreviewSchema, type SessionMessage, type SessionRecord } from './model.ts'

const publicAnswer = z.object({
  answer: z.string(), citations: z.array(z.string()).optional(),
  verificationBadge: z.string().optional(), slowSourceLabel: z.string().optional(),
  appPreview: appPreviewSchema.optional().catch(undefined),
})

const completed = "owner=? AND scope='chief_ask' AND main_question IS NOT NULL AND status='completed'"

/** What the owner asked in the main conversation turn this session is answering right now. */
export function pendingChiefQuestion(db: DatabaseSync, owner: string, sessionId: string): string | undefined {
  const row = db.prepare(`SELECT main_question FROM durable_requests
    WHERE owner=? AND scope='chief_ask' AND session_id=? AND status='in_flight' ORDER BY rowid DESC LIMIT 1`).get(owner, sessionId)
  return typeof row?.main_question === 'string' && row.main_question ? row.main_question : undefined
}

export function latestChiefMessage(db: DatabaseSync, owner: string) {
  const row = db.prepare(`SELECT rowid,updated_at FROM durable_requests WHERE ${completed} ORDER BY rowid DESC LIMIT 1`).get(owner)
  return { at: Number(row?.updated_at ?? 0), revision: Number(row?.rowid ?? 0) }
}

// Never expose the execution transcript, prompts, tool data or private rewrites in the room.
export function chiefMessages(db: DatabaseSync, room: SessionRecord): SessionMessage[] {
  const rows = db.prepare(`SELECT request_id,main_question,response_json,created_at,updated_at
    FROM durable_requests WHERE ${completed} ORDER BY rowid DESC LIMIT 80`).all(room.owner)
  const messages: SessionMessage[] = []
  for (const row of rows.reverse()) {
    if (typeof row.response_json !== 'string' || typeof row.main_question !== 'string') continue
    let result: unknown
    try { result = JSON.parse(row.response_json) } catch { continue }
    const parsed = publicAnswer.safeParse(result)
    if (!parsed.success) continue
    const { answer, citations, verificationBadge, slowSourceLabel, appPreview } = parsed.data
    const stream = room.id
    if (row.main_question) messages.push({
      id: row.request_id + ':user', stream, author: room.owner, name: room.owner,
      isSelf: true, text: row.main_question, at: Number(row.created_at),
    })
    messages.push({
      id: row.request_id + ':assistant', stream, author: room.specId ?? room.id, name: room.title,
      isSelf: false, text: answer, at: Number(row.updated_at),
      ...(citations?.[0] && { reference: citations[0] }), ...(verificationBadge && { verificationBadge }),
      ...(slowSourceLabel && { slowSourceLabel }), ...(appPreview && { appPreview }),
    })
  }
  return messages
}
