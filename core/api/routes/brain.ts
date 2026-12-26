import { z } from 'zod'
import type { UnavailableReason } from '../../reading/models.ts'
import { refSchema } from '../../domain.ts'
import { sessionIdSchema, type SessionRecord } from '../../sessions/model.ts'
import { factLines } from '../../knowledge/about-you.ts'
import { sessionDirectory } from '../../sessions/providers.ts'
import { decodeSource } from '../../knowledge/document-source.ts'
import { answerFromDocuments } from '../../knowledge/document-answer.ts'
import { synthesizeDocuments } from '../../knowledge/document-synthesis.ts'
import { containsSecret, DocumentConversionError } from '../../knowledge/ingest/document.ts'
import { detectL4OrSecretLeak, MemfsPreCommitError } from '../../knowledge/memfs-guards.ts'
import type { DocumentScope } from '../../knowledge/scope.ts'
import { computeDocumentId, indexDocument, listDocuments, readExcerpt, removeDocument } from '../../knowledge/scoped-documents.ts'
import { reply } from '../contract.ts'
import { ApiError, readJson, resolveRequestProvenance, respond, type ApiRouteContext } from '../context.ts'
import {
  askDocuments, assistantNotes, importDocument, listBrainPages, readDocumentPart, removeAssistantNote, sessionDocuments,
} from './brain.contract.ts'

const documentKeySchema = z.string().regex(/^[a-f0-9]{32}$/u)
const extendedScopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('brain') }).strict(),
  z.object({ kind: z.literal('owner') }).strict(),
  z.object({ kind: z.literal('session'), sessionId: sessionIdSchema }).strict(),
  z.object({ kind: z.literal('assistant'), specId: z.string().min(1).max(256) }).strict(),
])

const extendedImportBodySchema = z.object({
  scope: extendedScopeSchema.optional(),
  source: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('file'), path: z.string().min(1).max(4096), mediaType: z.string().max(512).optional(),
      data: z.string().min(1).max(11_184_812),
    }).strict(),
    z.object({ kind: z.literal('url'), url: z.string().max(2048) }).strict(),
    z.object({ kind: z.literal('note'), text: z.string().trim().min(1).max(100_000) }).strict(),
  ]),
}).strict()

const extendedExcerptBodySchema = z.object({
  scope: extendedScopeSchema.optional(),
  id: documentKeySchema,
  revision: documentKeySchema,
  part: z.number().int().positive().max(999999),
}).strict()

const extendedAskBodySchema = z.object({
  scope: extendedScopeSchema.optional(),
  query: z.string().trim().min(1).max(2000),
}).strict()

type RawExtendedScope = z.infer<typeof extendedScopeSchema>

async function resolve(ctx: ApiRouteContext, rawScope?: RawExtendedScope): Promise<{
  effectiveScope: DocumentScope
  session?: SessionRecord
}> {
  if (!rawScope || rawScope.kind === 'brain' || rawScope.kind === 'owner') {
    return { effectiveScope: { kind: 'brain' } }
  }
  const record = rawScope.kind === 'session' ? (await sessionDirectory(ctx.deps, ctx.owner)).get(rawScope.sessionId)?.record : undefined
  const found = rawScope.kind === 'session' ? record
    : !rawScope.specId.startsWith('app.') && ctx.deps.harness?.store.getAgentSpec(rawScope.specId)?.owner === ctx.owner
  if (!found) throw new ApiError(404, 'Knowledge scope unavailable')
  // Fix the `scoped/` blackhole (`I4`): documents attached to the Brain UI session (`record.kind === 'brain'`)
  // normalize to `owner-global` work knowledge (`{ kind: 'brain' }`) so Brain search AND Chief find them immediately!
  if (rawScope.kind === 'session' && record?.kind === 'brain') {
    return { effectiveScope: { kind: 'brain' }, session: record }
  }
  return { effectiveScope: rawScope, session: record }
}

function localOnly(ctx: ApiRouteContext, scope: DocumentScope, session?: SessionRecord) {
  if (scope.kind === 'assistant') return true
  if (scope.kind === 'brain') return false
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

async function ask(ctx: ApiRouteContext, rawScope: RawExtendedScope | undefined, query: string) {
  const { auth, deps, owner, req, res } = ctx
  const { effectiveScope: scope, session } = await resolve(ctx, rawScope)
  const router = deps.memoryRouter!
  const db = router.dualBrain.workAdapter.getDatabase()
  const { readingModels: models, usage } = deps.store.context.services
  const limit = 10
  const focus = scope.kind === 'brain' ? { includeBrain: true } : scope
  function fallback(reason: UnavailableReason) {
    const hits = router.isPaused(owner) ? [] : router.searchDocuments(owner, focus, query, limit)
    const answer = answerFromDocuments(query, hits)
    reply(res, askDocuments, answer, { 'X-Mec-Brain-Fallback': reason })
  }
  if (router.isPaused(owner)) return fallback('paused')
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
    const { effectiveScope: latestScope, session: latest } = await resolve(ctx, rawScope)
    return localOnly(ctx, latestScope, latest) === restricted && models.describe()?.judge === reader.judge && stillAllowed()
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
  const { auth, deps, owner, req, res, path, url } = ctx
  if (!auth.isOwnerToken) throw new ApiError(403, 'Owner token required')
  const router = deps.memoryRouter
  if (!router) throw new ApiError(503, 'Brain unavailable')
  const index = router.dualBrain.workAdapter
  const db = index.getDatabase()
  if (req.method === 'GET' && path.length === 5 && path[2] === 'sessions' && path[3]) {
    const { effectiveScope } = await resolve(ctx, { kind: 'session', sessionId: path[3] })
    reply(res, sessionDocuments, { items: router.isPaused(owner) ? [] : listDocuments(db, owner, effectiveScope) })
    return true
  }
  if (req.method === 'GET' && path.length === 4 && path[3] === 'documents') {
    respond(res, 200, { items: router.isPaused(owner) ? [] : listDocuments(db, owner, { kind: 'brain' }) })
    return true
  }
  if (req.method === 'DELETE' && path.length === 5 && path[3] === 'documents' && path[4]) {
    if (auth.owner !== owner || resolveRequestProvenance(req, auth).untrusted) {
      throw new ApiError(403, 'Trusted owner token required')
    }
    if (router.isPaused(owner)) throw new ApiError(409, 'Memory is paused by owner')
    const parsedId = documentKeySchema.safeParse(path[4])
    if (!parsedId.success) throw new ApiError(400, 'Invalid document id')
    const sessionIdParam = url.searchParams.get('sessionId')?.trim()
    let deleted = false
    if (sessionIdParam) {
      const { effectiveScope } = await resolve(ctx, { kind: 'session', sessionId: sessionIdParam })
      deleted = removeDocument(index, owner, effectiveScope, parsedId.data)
    } else {
      deleted = removeDocument(index, owner, { kind: 'brain' }, parsedId.data)
    }
    if (!deleted) throw new ApiError(404, 'Document not found')
    router.invalidateCache()
    router.markGraphDirty('work')
    respond(res, 200, { deleted: true, id: parsedId.data })
    return true
  }
  if (req.method === 'GET' && path.length === 5 && path[3] === 'notes' && path[4]) {
    const { effectiveScope } = await resolve(ctx, { kind: 'assistant', specId: path[4] })
    reply(res, assistantNotes, { items: router.isPaused(owner) ? [] : listDocuments(db, owner, effectiveScope) })
    return true
  }
  if (req.method === 'DELETE' && path.length === 6 && path[3] === 'notes' && path[4]) {
    if (router.isPaused(owner)) throw new ApiError(409, 'Memory is paused by owner')
    const input = removeAssistantNote.spec.params.safeParse({ specId: path[4], id: path[5] })
    if (!input.success) throw new ApiError(400, 'Invalid note')
    const { specId, id } = input.data
    await resolve(ctx, { kind: 'assistant', specId })
    if (!router.removeNote(owner, specId, id)) throw new ApiError(404, 'Note not found')
    reply(res, removeAssistantNote, { deleted: true, id })
    return true
  }
  if (req.method === 'GET' && path.length === 4 && path[3] === 'pages') {
    if (router.isPaused(owner)) {
      reply(res, listBrainPages, { people: [], known: [], imported: [], items: [] })
      return true
    }
    const directory = await sessionDirectory(deps, owner)
    const sessions = directory.list()
    const people = sessions.flatMap(({ id, kind, title, source }) => {
      const entry = kind === 'person' && directory.get(id)
      const counts = entry && router.people.summaryForSession?.(owner, entry.seed)
      return counts ? [{ sessionId: id, title, source: source?.label, ...counts }] : []
    }).sort((a, b) => b.lastAt - a.lastAt)
    const covered = new Set(sessions.flatMap(({ id, kind }) => {
      const key = kind === 'person' ? directory.get(id)?.seed.key[3] : undefined
      return key ? router.people.scanQuery(owner, key).map(person => person.pageSlug) : []
    }))
    const reader = { caller: 'owner', maxSensitivity: 'normal' } as const
    const known = router.directory.listPages('work', reader).filter(slug => slug.startsWith('people/') && !covered.has(slug)).flatMap(slug => {
      const page = router.directory.readPage('work', slug, reader)
      const facts = page ? factLines(page.compiledTruth) : ''
      return page && facts && !/-evidence-\d+$/u.test(slug) ? [{ slug, title: page.title, facts, updatedAt: page.updatedAt }] : []
    }).sort((a, b) => b.updatedAt - a.updatedAt)
    const imported = (['work', 'private'] as const).flatMap(brain => router.directory.listPages(brain, { caller: 'owner', maxSensitivity: 'l4' })
      .filter(slug => slug.startsWith('imports/')).flatMap(slug => {
        const page = router.directory.readPage(brain, slug, { caller: 'owner', maxSensitivity: 'l4' })
        return page ? [{ brain, slug, title: page.title, updatedAt: page.updatedAt }] : []
      }))
    const brainSession = sessions.find(s => s.kind === 'brain')
    const brainSessionId = brainSession?.id ?? 'core:brain:global'
    const brainSessionTitle = brainSession?.title ?? 'Brain'
    const globalItems = listDocuments(db, owner, { kind: 'brain' }).map(page => ({
      sessionId: brainSessionId,
      sessionTitle: brainSessionTitle,
      page,
    }))
    const sessionItems = sessions
      .filter(s => s.kind !== 'brain')
      .flatMap(s =>
        listDocuments(db, owner, { kind: 'session', sessionId: s.id }).map(page => ({
          sessionId: s.id, sessionTitle: s.title, page,
        })))
    const items = [...globalItems, ...sessionItems]
    reply(res, listBrainPages, { people, known, imported, items: items.sort((a, b) => b.page.updatedAt - a.page.updatedAt) })
    return true
  }
  if (req.method !== 'POST' || path.length !== 4) throw new ApiError(404, 'Unknown knowledge route')
  if (path[3] === 'documents') {
    if (auth.owner !== owner || resolveRequestProvenance(req, auth).untrusted) {
      throw new ApiError(403, 'Trusted owner token required')
    }
    if (router.isPaused(owner)) {
      throw new ApiError(409, 'Memory is paused by owner')
    }
    const input = extendedImportBodySchema.safeParse(await readJson(req, 12 * 1024 * 1024))
    if (!input.success) throw new ApiError(400, 'Invalid attachment')
    const { scope: rawScope, source } = input.data
    const { effectiveScope } = await resolve(ctx, rawScope)
    if (effectiveScope.kind === 'assistant' && source.kind !== 'note') throw new ApiError(400, 'Expected assistant note')
    try {
      const doc = await decodeSource(source)
      const { effectiveScope: confirmedScope } = await resolve(ctx, rawScope)
      const candidateDocId = computeDocumentId(doc.path)
      if (router.isDocumentTombstoned(owner, { documentId: candidateDocId, path: doc.path, title: doc.title, text: doc.chunks.map(c => c.text).join('\n') }, ctx.nowMs)) {
        throw new ApiError(409, 'Document is blocked by an active forget tombstone')
      }
      const page = indexDocument(index, owner, confirmedScope, doc, ctx.nowMs)
      router.invalidateCache()
      if (confirmedScope.kind === 'brain') router.markGraphDirty('work')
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
    if (router.isPaused(owner)) throw new ApiError(409, 'Memory is paused by owner')
    const input = extendedExcerptBodySchema.safeParse(await readJson(req))
    if (!input.success) throw new ApiError(400, 'Invalid citation')
    const { scope: rawScope, id, revision, part } = input.data
    const { effectiveScope } = await resolve(ctx, rawScope)
    const excerpt = readExcerpt(db, owner, effectiveScope, id, part, revision)
    if (!excerpt) throw new ApiError(404, 'Citation unavailable')
    reply(res, readDocumentPart, { excerpt })
    return true
  }
  if (path[3] === 'ask') {
    const input = extendedAskBodySchema.safeParse(await readJson(req))
    if (!input.success) throw new ApiError(400, 'Invalid question')
    const { scope: rawScope, query } = input.data
    await ask(ctx, rawScope, query)
    return true
  }
  throw new ApiError(404, 'Unknown knowledge route')
}
