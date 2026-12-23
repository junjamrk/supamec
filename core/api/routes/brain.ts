import type { UnavailableReason } from '../../reading/models.ts'
import { refSchema } from '../../domain.ts'
import type { SessionRecord } from '../../sessions/model.ts'
import { sessionDirectory } from '../../sessions/providers.ts'
import { decodeSource } from '../../knowledge/document-source.ts'
import { answerFromDocuments } from '../../knowledge/document-answer.ts'
import { synthesizeDocuments } from '../../knowledge/document-synthesis.ts'
import { containsSecret, DocumentConversionError } from '../../knowledge/ingest/document.ts'
import { detectL4OrSecretLeak, MemfsPreCommitError } from '../../knowledge/memfs-guards.ts'
import type { DocumentScope } from '../../knowledge/scope.ts'
import { indexDocument, listDocuments, readExcerpt } from '../../knowledge/scoped-documents.ts'
import { reply } from '../contract.ts'
import { ApiError, readJson, resolveRequestProvenance, type ApiRouteContext } from '../context.ts'
import {
  askDocuments, assistantNotes, importDocument, listBrainPages, readDocumentPart, removeAssistantNote, sessionDocuments,
} from './brain.contract.ts'

async function resolve(ctx: ApiRouteContext, scope: DocumentScope) {
  // Any assistant the owner has, enabled or not: a disabled assistant's notes stay listable and removable.
  const record = scope.kind === 'session' ? (await sessionDirectory(ctx.deps, ctx.owner)).get(scope.sessionId)?.record : undefined
  const found = scope.kind === 'session' ? record
    : !scope.specId.startsWith('app.') && ctx.deps.harness?.store.getAgentSpec(scope.specId)?.owner === ctx.owner
  if (!found) throw new ApiError(404, 'Knowledge scope unavailable')
  return record
}

function localOnly(ctx: ApiRouteContext, scope: DocumentScope, session?: SessionRecord) {
  if (scope.kind === 'assistant') return true
  const ids = [session?.specId, session?.foregroundSpecId]
  for (const id of ids) {
    if (!id) continue
    const spec = ctx.deps.harness?.store.getAgentSpec(id)
    if (spec?.owner !== ctx.owner || spec.maxSensitivity !== 'normal') return true
  }
  return session?.streams?.some(stream => {
    const ref = refSchema.safeParse(stream)
    return !ref.success || ctx.deps.streamSensitivity?.(ref.data) !== 'normal'
  }) ?? false
}

async function ask(ctx: ApiRouteContext, scope: DocumentScope, query: string) {
  const { auth, deps, owner, req, res } = ctx
  const session = await resolve(ctx, scope)
  const router = deps.memoryRouter!
  const db = router.dualBrain.workAdapter.getDatabase()
  const { readingModels: models, usage } = deps.store.context.services
  const limit = 10
  function fallback(reason: UnavailableReason) {
    const answer = answerFromDocuments(query, router.searchDocuments(owner, scope, query, limit))
    reply(res, askDocuments, answer, { 'X-Mec-Brain-Fallback': reason })
  }
  if (auth.owner !== owner || resolveRequestProvenance(req, auth).untrusted) return fallback('permission')
  if (!models || usage?.owner !== owner) return fallback('no_reading_source')
  const reader = models.describe()
  if (!reader) return fallback('no_reading_source')
  if (!reader.available) return fallback('provider_error')
  if (usage.limits.configuration().settings.paused) return fallback('paused')
  const restricted = localOnly(ctx, scope, session)
  if ((restricted && !reader.local) || containsSecret(query) || detectL4OrSecretLeak(query).leaked) return fallback('privacy')
  const excerpts = router.questionPassages(owner, scope, query, limit)
  const controller = new AbortController()
  const abort = () => controller.abort()
  const stillAllowed = () => !res.destroyed && excerpts.every(part =>
    readExcerpt(db, owner, scope, part.id, part.part, part.revision, 'reading')?.text === part.text)
  const current = async () => {
    const latest = await resolve(ctx, scope)
    return localOnly(ctx, scope, latest) === restricted && models.describe()?.judge === reader.judge && stillAllowed()
  }
  res.once('close', abort)
  try {
    const result = await synthesizeDocuments(models, {
      session: session?.id, origin: 'reading', use: 'reading', sensitivity: restricted ? 'l4' : 'normal',
      signal: controller.signal, stillAllowed,
    }, query, excerpts, current)
    if (!await current()) return fallback('permission')
    if (usage.limits.configuration().settings.paused) return fallback('paused')
    if ('reason' in result) return fallback(result.reason)
    reply(res, askDocuments, result)
  } finally {
    res.off('close', abort)
  }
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
    await ask(ctx, scope, query)
    return true
  }
  throw new ApiError(404, 'Unknown knowledge route')
}
