import { z } from 'zod'
import { sessionIdSchema } from '../../sessions/model.ts'
import { defineRoute } from '../contract.ts'

const documentKey = z.string().regex(/^[a-f0-9]{32}$/u)
const specId = z.string().min(1).max(256)
const scope = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('session'), sessionId: sessionIdSchema }).strict(),
  z.object({ kind: z.literal('assistant'), specId }).strict(),
])
export const document = z.object({
  id: documentKey, revision: documentKey, path: z.string(), title: z.string(),
  parts: z.number().int().positive(), updatedAt: z.number().int(),
})
const excerpt = document.extend({
  part: z.number().int().positive(), text: z.string(), startLine: z.number().int(), endLine: z.number().int(),
})
export const listBrainPages = defineRoute({
  method: 'GET', path: '/api/brain/pages', summary: 'View the knowledge held by active sessions.',
  response: z.object({
    items: z.array(z.object({ sessionId: sessionIdSchema, sessionTitle: z.string(), page: document })),
    people: z.array(z.object({
      sessionId: sessionIdSchema, title: z.string(), source: z.string().optional(),
      received: z.number().int(), sent: z.number().int(), lastAt: z.number().int(),
    })),
    /** Pages about people the owner spoke of, whom no listed conversation covers. */
    /** Pages the owner imported from another tool. */
    imported: z.array(z.object({ brain: z.enum(['work', 'private']), slug: z.string(), title: z.string(), updatedAt: z.number().int() })),
    known: z.array(z.object({ slug: z.string(), title: z.string(), facts: z.string(), updatedAt: z.number().int() })),
  }),
})
export const sessionDocuments = defineRoute({
  method: 'GET', path: '/api/sessions/{sessionId}/knowledge', summary: 'Read the documents attached to this session.',
  params: z.object({ sessionId: sessionIdSchema }), response: z.object({ items: z.array(document) }),
})
export const assistantNotes = defineRoute({
  method: 'GET', path: '/api/brain/notes/{specId}', summary: 'List notes for one owner assistant.',
  params: z.object({ specId }), response: z.object({ items: z.array(document) }),
})
export const removeAssistantNote = defineRoute({
  method: 'DELETE', path: '/api/brain/notes/{specId}/{id}', summary: 'Remove one note from an owner assistant.',
  params: z.object({ specId, id: documentKey }), response: z.object({ deleted: z.literal(true), id: documentKey }),
})
export const importDocument = defineRoute({
  method: 'POST', path: '/api/brain/documents', summary: 'Attach one file, public link or assistant note to a resolved scope.',
  body: z.object({
    scope,
    source: z.discriminatedUnion('kind', [
      z.object({
        kind: z.literal('file'), path: z.string().min(1).max(4096), mediaType: z.string().max(512).optional(),
        data: z.string().min(1).max(11_184_812),
      }).strict(),
      z.object({ kind: z.literal('url'), url: z.string().max(2048) }).strict(),
      z.object({ kind: z.literal('note'), text: z.string().trim().min(1).max(100_000) }).strict(),
    ]),
  }).strict(),
  response: z.object({ page: document }),
})
export const readDocumentPart = defineRoute({
  method: 'POST', path: '/api/brain/excerpt', summary: 'Read the exact cited part if the revision is current.',
  body: z.object({
    scope, id: documentKey, revision: documentKey, part: z.number().int().positive().max(999999),
  }).strict(),
  response: z.object({ excerpt }),
})
export const askDocuments = defineRoute({
  method: 'POST', path: '/api/brain/ask', summary: 'Return a cited answer drawn from one scope.',
  body: z.object({ scope, query: z.string().trim().min(1).max(2000) }).strict(),
  response: z.object({ citations: z.array(excerpt), answer: z.string().nullable() }),
})
