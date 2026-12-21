import { sessionDirectory } from '../../sessions/providers.ts'
import { decodeSource } from '../../knowledge/document-source.ts'
import { answerFromDocuments } from '../../knowledge/document-answer.ts'
import { DocumentConversionError } from '../../knowledge/ingest/document.ts'
import { MemfsPreCommitError } from '../../knowledge/memfs-guards.ts'
import type { DocumentScope } from '../../knowledge/scope.ts'
import { indexDocument, listDocuments, readExcerpt } from '../../knowledge/scoped-documents.ts'
import { reply } from '../contract.ts'
import { ApiError, readJson, type ApiRouteContext } from '../context.ts'
import {
  askDocuments, assistantNotes, importDocument, listBrainPages, readDocumentPart, removeAssistantNote, sessionDocuments,
} from './brain.contract.ts'

async function resolve(ctx: ApiRouteContext, scope: DocumentScope) {
  // Any assistant the owner has, enabled or not: a disabled assistant's notes stay listable and removable.
  const found = scope.kind === 'session' ? (await sessionDirectory(ctx.deps, ctx.owner)).get(scope.sessionId)
    : !scope.specId.startsWith('app.') && ctx.deps.harness?.store.getAgentSpec(scope.specId)?.owner === ctx.owner
  if (!found) throw new ApiError(404, 'Knowledge scope unavailable')
}

export async function handleBrain(ctx: ApiRouteContext): Promise<boolean> {
  const { auth, deps, owner, req, res, path } = ctx
  if (!auth.isOwnerToken) throw new ApiError(403, 'Owner token required')
  const router = deps.memoryRouter
  if (!router) throw new ApiError(503, 'Brain unavailable')
  const index = router.dualBrain.workAdapter
  const db = index.getDatabase()
  if (req.method === 'GET' && path.length === 5 && path[2] === 'sessions' && path[3]) {
    const scope = { kind: 'session', sessionId: path[3] } as const
    await resolve(ctx, scope)
    reply(res, sessionDocuments, { items: listDocuments(db, owner, scope) })
    return true
  }
  if (req.method === 'GET' && path.length === 5 && path[3] === 'notes' && path[4]) {
    const scope = { kind: 'assistant', specId: path[4] } as const
    await resolve(ctx, scope)
    reply(res, assistantNotes, { items: listDocuments(db, owner, scope) })
    return true
  }
  if (req.method === 'DELETE' && path.length === 6 && path[3] === 'notes' && path[4]) {
    const input = removeAssistantNote.spec.params.safeParse({ specId: path[4], id: path[5] })
    if (!input.success) throw new ApiError(400, 'Invalid note')
    const { specId, id } = input.data
    await resolve(ctx, { kind: 'assistant', specId })
    if (!router.removeNote(owner, specId, id)) throw new ApiError(404, 'Note not found')
    reply(res, removeAssistantNote, { deleted: true, id })
    return true
  }
  if (req.method === 'GET' && path.length === 4 && path[3] === 'pages') {
    const directory = await sessionDirectory(deps, owner)
    const sessions = directory.list()
    const people = sessions.flatMap(({ id, kind, title, source }) => {
      const entry = kind === 'person' && directory.get(id)
      const counts = entry && router.people.summaryForSession?.(owner, entry.seed)
      return counts ? [{ sessionId: id, title, source: source?.label, ...counts }] : []
    }).sort((a, b) => b.lastAt - a.lastAt)
    const items = sessions.flatMap(s =>
      listDocuments(db, owner, { kind: 'session', sessionId: s.id }).map(page => ({
        sessionId: s.id, sessionTitle: s.title, page,
      })))
    reply(res, listBrainPages, { people, items: items.sort((a, b) => b.page.updatedAt - a.page.updatedAt) })
    return true
  }
  if (req.method !== 'POST' || path.length !== 4) throw new ApiError(404, 'Unknown knowledge route')
  if (path[3] === 'documents') {
    const input = importDocument.spec.body.safeParse(await readJson(req, 12 * 1024 * 1024))
    if (!input.success) throw new ApiError(400, 'Invalid attachment')
    const { scope, source } = input.data
    await resolve(ctx, scope)
    if (scope.kind === 'assistant' && source.kind !== 'note') throw new ApiError(400, 'Expected assistant note')
    try {
      const doc = await decodeSource(source)
      await resolve(ctx, scope)
      const page = indexDocument(index, owner, scope, doc, ctx.nowMs)
      router.invalidateCache()
      reply(res, importDocument, { page })
    } catch (err) {
      if (err instanceof ApiError) throw err
      if (err instanceof MemfsPreCommitError) throw new ApiError(422, 'secret')
      if (err instanceof DocumentConversionError) throw new ApiError(422, err.code)
      throw new ApiError(422, source.kind === 'url' ? 'unavailable' : 'malformed')
    }
    return true
  }
  if (path[3] === 'excerpt') {
    const input = readDocumentPart.spec.body.safeParse(await readJson(req))
    if (!input.success) throw new ApiError(400, 'Invalid citation')
    const { scope, id, revision, part } = input.data
    await resolve(ctx, scope)
    const excerpt = readExcerpt(db, owner, scope, id, part, revision)
    if (!excerpt) throw new ApiError(404, 'Citation unavailable')
    reply(res, readDocumentPart, { excerpt })
    return true
  }
  if (path[3] === 'ask') {
    const input = askDocuments.spec.body.safeParse(await readJson(req))
    if (!input.success) throw new ApiError(400, 'Invalid question')
    const { scope, query } = input.data
    await resolve(ctx, scope)
    const passages = router.searchDocuments(owner, scope, query, 10)
    reply(res, askDocuments, answerFromDocuments(query, passages))
    return true
  }
  throw new ApiError(404, 'Unknown knowledge route')
}
