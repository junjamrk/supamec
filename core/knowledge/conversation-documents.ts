import type { DatabaseSync } from 'node:sqlite'
import { scopedMatches } from './memory/scoped-lane.ts'
import { listDocuments, readExcerpt, type DocumentExcerpt } from './scoped-documents.ts'

const MAX_EXCERPTS = 4
const MAX_CHARS = 1_200

export interface ConversationDocument { title: string, lines: string, text: string }

/**
 * What the files attached to a conversation say about one message: the passages that match it, or the
 * opening of each file when nothing does. Only this conversation's own files are searched.
 */
export function conversationDocuments(db: DatabaseSync, owner: string, sessionId: string, message: string): ConversationDocument[] {
  const scope = { kind: 'session', sessionId } as const
  const files = listDocuments(db, owner, scope)
  if (!files.length) return []
  const own = new Set(files.map(file => file.id))
  const matched = scopedMatches(db, owner, { sessionId }, message, MAX_EXCERPTS)
    .sort((a, b) => b.score - a.score).map(match => match.excerpt).filter(excerpt => own.has(excerpt.id))
  const excerpts: DocumentExcerpt[] = matched.length ? matched
    : files.flatMap(file => readExcerpt(db, owner, scope, file.id, 1, file.revision) ?? [])
  return excerpts.slice(0, MAX_EXCERPTS).map(({ title, startLine, endLine, text }) =>
    ({ title, lines: `${startLine}-${endLine}`, text: text.trim().slice(0, MAX_CHARS) }))
}
