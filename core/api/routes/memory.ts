import { z } from 'zod'
import { NoteRefusedError } from '../../knowledge/assistant-notes.ts'
import { editClaimControl, isMemorySystemPaused } from '../../knowledge/memory-controls.ts'
import { isSafeProfileField } from '../../knowledge/owner-profile.ts'
import { sessionMemory } from '../../sessions/memory.ts'
import { reply } from '../contract.ts'
import type { ClaimStatus, KbClaimRecord } from '../../knowledge/claims-store.ts'
import { formatDreamBriefSummary } from '../../knowledge/dream-worktree.ts'
import { type DreamPageConsolidation } from '../../knowledge/dream.ts'
import { brainForMemory, type BrainKind, type TrustTag } from '../../knowledge/trust.ts'
import { DocumentConversionError } from '../../knowledge/ingest/document.ts'
import { MemfsPreCommitError } from '../../knowledge/memfs-guards.ts'
import { isL4Record } from '../../security/http-csrf.ts'
import {
  ApiError,
  hasSessionToolPermission,
  provenanceSchema,
  readJson,
  readJsonOptional,
  resolveRequestProvenance,
  respond,
  type ApiRouteContext,
} from '../context.ts'
import {
  deleteMemoryPage, getMemoryPage, getMemoryStatus, listMemory,
  runDream, searchMemory, setMemoryPaused,
  undoMemory, writeMemory,
} from './memory.contract.ts'
import { handleProposalsAndLearningsRoutes } from './proposals.ts'

type WireTrustTag = 'owner_verified' | 'agent_dreamed' | 'third_party_untrusted' | 'repo_declared'
function toWireTrustTag(tag: TrustTag): WireTrustTag {
  return tag === 'agent_consolidated' ? 'agent_dreamed' : tag
}
function toWireClaim<T extends KbClaimRecord>(c: T): Omit<T, 'trustTag'> & { trustTag: WireTrustTag } {
  return { ...c, trustTag: toWireTrustTag(c.trustTag) }
}

const forgetBodySchema = z.object({
  query: z.string().trim().min(1).max(500).optional(),
  claimId: z.string().trim().min(1).max(120).optional(),
  pageSlug: z.string().trim().min(1).max(240).optional(),
  documentId: z.string().trim().min(1).max(120).optional(),
  brains: z.array(z.enum(['work', 'private'])).optional(),
  readdBlockedDays: z.number().int().min(1).max(3650).optional(),
  reason: z.string().trim().max(240).optional(),
}).strict().superRefine((val, ctx) => {
  const selectors = [val.query, val.claimId, val.pageSlug, val.documentId].filter(s => Boolean(s && s.length > 0))
  if (selectors.length === 0) {
    ctx.addIssue({ code: 'custom', message: 'Exactly one selector (query, claimId, pageSlug, or documentId) is required' })
  } else if (selectors.length > 1) {
    ctx.addIssue({ code: 'custom', message: 'Selectors (query, claimId, pageSlug, documentId) are mutually exclusive' })
  }
})

const importBodySchema = z.object({
  format: z.enum(['markdown', 'claude', 'chatgpt']),
  payload: z.unknown(),
  targetBrain: z.enum(['work', 'private', 'auto']).optional(),
  allowPrivate: z.boolean().optional(),
}).strict()

const claimPatchSchema = z.object({
  value: z.unknown().optional(),
  qualifier: z.string().max(240).optional(),
  status: z.enum(['active', 'contested', 'superseded', 'retracted', 'expired']).optional(),
  confidence: z.number().min(0).max(1).optional(),
}).strict().refine(
  d => d.value !== undefined || d.qualifier !== undefined || d.status !== undefined || d.confidence !== undefined,
  { message: 'Claim patch must specify at least one field' },
)

const speakingStylePutSchema = z.object({
  scopeKind: z.enum(['global', 'channel', 'session']),
  scopeId: z.string().trim().min(1).max(240),
  brain: z.enum(['work', 'private']).optional(),
  styleText: z.string().trim().min(1).max(32_000),
  rules: z.array(z.string().trim().min(1).max(4_000)).max(64).optional(),
  append: z.boolean().optional(),
}).strict()

export async function handleMemoryRoutes(resource: string, ctx: ApiRouteContext): Promise<boolean> {
  if (await handleProposalsAndLearningsRoutes(resource, ctx)) return true

  const { req, res, path, url, deps, auth, owner, nowMs } = ctx

  if (resource === 'memory') {
    const access = auth.sessionClaims && sessionMemory(deps.store.harness, auth.sessionClaims)
    if (!auth.isOwnerToken && !access) throw new ApiError(403, 'Session has no brain access')
    const activeDualBrain = deps.memoryRouter?.dualBrain ?? deps.dualBrain
    if (path.length === 3 && req.method === 'GET') {
      const rawSec = url.searchParams.get('section')
      const section = rawSec && ['user', 'soul', 'memory', 'fact'].includes(rawSec)
        ? rawSec as 'user' | 'soul' | 'memory' | 'fact'
        : undefined
      const project = access?.projectSlug ?? (url.searchParams.get('project') || undefined)
      const includeReverted = url.searchParams.get('all') === '1'
      const items = deps.memoryRouter
        ? deps.memoryRouter.listCompatMemory(owner, {
            section,
            project,
            includeReverted,
            maxSensitivity: auth.isOwnerToken ? 'l4' : (auth.sessionClaims?.maxSensitivity ?? 'normal'),
            caller: auth.isOwnerToken ? 'owner' : 'external',
          })
        : deps.store.ownerMemory.listMemory(owner, { section, project, includeReverted })
      const safeItems = auth.isOwnerToken && !resolveRequestProvenance(req, auth).untrusted
        ? items
        : items.filter(item => !isL4Record(item) && (item as { brain?: string }).brain !== 'private')
      reply(res, listMemory, { items: safeItems })
      return true
    }
    if (path.length === 3 && req.method === 'POST') {
      const parsed = writeMemory.spec.body.safeParse(await readJson(req))
      if (!parsed.success) throw new ApiError(400, 'Invalid memory payload')
      if (deps.store.knowledgeJournal.isMemoryPaused(owner).paused) {
        respond(res, 409, { error: 'Memory is paused by owner', code: 'memory_paused' })
        return true
      }
      const prov = resolveRequestProvenance(req, auth, parsed.data.provenance)
      const { section, project, key, value, brain } = parsed.data
      if (prov.untrusted) {
        if (section === 'user' || section === 'soul') throw new ApiError(403, 'Only the local owner can change the private profile')
        // Only a verified session names the assistant; its write stays in its own notes.
        const specId = access ? access.focus.specId : undefined
        const claims = auth.sessionClaims
        if (!specId || !claims) throw new ApiError(403, 'Untrusted memory writes need an assistant session')
        if (!deps.memoryRouter) throw new ApiError(503, 'Brain unavailable')
        try {
          const note = deps.memoryRouter.writeNote({
            owner, specId, writerClearance: claims.maxSensitivity, section, project, key, value, at: nowMs,
          })
          reply(res, writeMemory, { applied: false, note: { specId, ...note } })
        } catch (err) {
          if (err instanceof NoteRefusedError) throw new ApiError(err.reason === 'writer_clearance' ? 403 : 422, err.reason)
          if (err instanceof MemfsPreCommitError || err instanceof DocumentConversionError) throw new ApiError(422, 'secret')
          throw err
        }
        return true
      }
      // Trusted provenance only comes with the owner token, so this is the local owner.
      const profile = section === 'user' || section === 'soul'
      if (profile && !isSafeProfileField(project ?? 'global', key, value)) {
        throw new ApiError(400, 'Invalid private profile field')
      }
      const writeInput = {
        owner, section, project, key, value, brain,
        reason: parsed.data.reason,
        sourceRef: parsed.data.sourceRef ?? prov.sourceRef ?? `${prov.sourceLabel}:http`,
        origin: 'owner_local' as const,
        at: nowMs,
      }
      const resWrite = deps.memoryRouter
        ? deps.memoryRouter.writeCompatMemory(writeInput)
        : deps.store.ownerMemory.writeMemory(writeInput)
      await deps.memoryRouter?.pages.settled()
      // The router and the perception graph share ClaimsStore. Registering the same observation
      // twice would reinforce it twice and would turn a fact into a second, unrelated decision.
      if (!profile && !deps.memoryRouter) {
        await (deps.perceptionBridge ?? deps.store.context.services.perceptionBridge)?.registerOwnerVerified({
          owner,
          brain: brainForMemory(writeInput),
          kind: 'memory',
          predicate: section === 'fact' ? 'invariant' : 'decision',
          // The project the store recorded (global when the write named none), so both describe one claim.
          subjectId: resWrite.record.project,
          topicKey: writeInput.key,
          value: writeInput.value,
          sourceRef: writeInput.sourceRef,
          nowMs,
        }).catch(() => {})
      }
      reply(res, writeMemory, resWrite)
      return true
    }
    if (path.length === 4 && path[3] === 'search') {
      if (!hasSessionToolPermission(auth, ['memory_search', 'query_kb', 'query_knowledge_base'])) {
        throw new ApiError(403, 'Session lacks knowledge search permission')
      }
      if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
      const query = (url.searchParams.get('q') ?? url.searchParams.get('query') ?? '').trim()
      const limitRaw = Number(url.searchParams.get('limit') ?? 10)
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(50, Math.floor(limitRaw))) : 10
      const brainParam = url.searchParams.get('brain')
      const brains: BrainKind[] | undefined =
        brainParam === 'private' || brainParam === 'work' ? [brainParam] : undefined
      const prov = resolveRequestProvenance(req, auth)
      const caller = prov.untrusted ? 'external' : 'owner'
      const maxSensitivity = prov.untrusted ? 'normal' : prov.maxSensitivity
      if (deps.memoryRouter) {
        const retrieved = await deps.memoryRouter.retrieve({
          owner,
          query,
          focus: access?.focus,
          appliesTo: access?.projectSlug ? [access.projectSlug] : undefined,
          caller,
          maxSensitivity,
          ...(brains ? { brains } : {}),
          limit,
        })
        reply(res, searchMemory, {
          ...retrieved,
          sections: retrieved.sections.map(s => ({ ...s, trustTag: toWireTrustTag(s.trustTag) })),
          claims: retrieved.claims.map(ch => ({ ...ch, claim: toWireClaim(ch.claim) })),
          conflicts: retrieved.conflicts.map(cg => ({
            ...cg,
            claims: cg.claims.map(ch => ({ ...ch, claim: toWireClaim(ch.claim) })),
          })),
        })
        return true
      }
      respond(res, 503, { error: 'MemoryRouter is not configured on this host' })
      return true
    }
    if (path.length >= 5 && path[3] === 'pages') {
      if (!activeDualBrain) {
        respond(res, 503, { error: 'DualBrainKB is not configured on this host' })
        return true
      }
      const prov = resolveRequestProvenance(req, auth)
      const caller = prov.untrusted ? 'external' : 'owner'
      const rawRest = path.slice(4).filter(Boolean)
      let brain: BrainKind = url.searchParams.get('brain') === 'private' ? 'private' : 'work'
      let slugParts = rawRest
      if (rawRest[0] === 'work' || rawRest[0] === 'private') {
        brain = rawRest[0]
        slugParts = rawRest.slice(1)
      }
      const slug = slugParts.join('/').trim()
      if (!slug) {
        respond(res, 400, { error: 'Page slug is required' })
        return true
      }
      if (caller === 'external' && brain === 'private') {
        respond(res, 403, { error: 'External caller cannot access private-brain', invariant: 'I3' })
        return true
      }
      if (req.method === 'GET') {
        if (!deps.memoryRouter) { respond(res, 503, { error: 'MemoryRouter is unavailable' }); return true }
        const page = deps.memoryRouter.directory.readPage(brain, slug, { caller, maxSensitivity: prov.maxSensitivity })
        if (!page) { respond(res, 404, { error: 'KB page not found' }); return true }
        reply(res, getMemoryPage, { page: { ...page, trustTag: toWireTrustTag(page.trustTag) } })
        return true
      }
      if (prov.untrusted) {
        respond(res, 403, { error: 'Untrusted caller cannot write or delete KB pages directly', invariant: 'I6' })
        return true
      }
      if (req.method === 'DELETE') {
        if (isMemorySystemPaused(deps.store, owner).paused) {
          respond(res, 409, { error: 'Memory is paused by owner', code: 'memory_paused' })
          return true
        }
        const deleted = await activeDualBrain.deletePage(brain, slug, `kb(${brain}): delete ${slug} via API`)
        if (!deleted) { respond(res, 404, { error: 'KB page not found' }); return true }
        reply(res, deleteMemoryPage, { deleted: true, brain, slug })
        return true
      }
      respond(res, 405, { error: 'Method not allowed' })
      return true
    }
    if (path.length === 4 && path[3] === 'status') {
      if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
      if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
      const pause = deps.store.knowledgeJournal.isMemoryPaused(owner)
      const dreamRuns = deps.store.knowledgeJournal.listDreamRuns(owner, { limit: 20 })
      const latestCommitted = dreamRuns.find(r => r.status === 'committed' && r.pagesUpdated > 0) ?? null
      const morningBrief = latestCommitted
        ? {
            dream_id: latestCommitted.dreamId,
            pages_updated: latestCommitted.pagesUpdated,
            summary: formatDreamBriefSummary(latestCommitted),
            status: latestCommitted.status,
            diff_summary: latestCommitted.diffSummary,
            created_at: latestCommitted.createdAt,
          }
        : null
      reply(res, getMemoryStatus, {
        paused: pause.paused,
        reason: pause.reason,
        updated_at: pause.updatedAt,
        dream_runs: dreamRuns,
        latest_dream: dreamRuns[0] ?? null,
        morning_brief: morningBrief,
      })
      return true
    }
    if (path.length === 4 && path[3] === 'pause') {
      if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      const parsed = setMemoryPaused.spec.body.safeParse(await readJson(req))
      if (!parsed.success) throw new ApiError(400, 'Invalid memory pause payload')
      const updated = deps.store.knowledgeJournal.setMemoryPaused(
        owner,
        parsed.data.paused,
        nowMs,
        parsed.data.reason ?? '',
      )
      deps.memoryRouter?.invalidateCache(owner)
      reply(res, setMemoryPaused, {
        paused: updated.paused,
        reason: updated.reason,
        updated_at: updated.updatedAt,
      })
      return true
    }
    if (path.length === 4 && path[3] === 'dream') {
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      if (!deps.dreamEngine) {
        respond(res, 503, { error: 'DreamEngine is not configured on this host' })
        return true
      }
      const prov = resolveRequestProvenance(req, auth)
      if (prov.untrusted) {
        respond(res, 403, { error: 'Untrusted provenance cannot trigger dream consolidation', invariant: 'I6' })
        return true
      }
      const parsed = runDream.spec.body.safeParse(await readJsonOptional(req))
      if (!parsed.success) throw new ApiError(400, 'Invalid dream trigger payload')
      const triggerKind = parsed.data.trigger_kind ?? parsed.data.triggerKind ?? 'manual'
      const consolidations: DreamPageConsolidation[] | undefined = parsed.data.pages?.map(p => ({
        slug: p.slug,
        ...(p.title !== undefined ? { title: p.title } : {}),
        ...((p.compiledTruth ?? p.compiled_truth) !== undefined
          ? { compiledTruth: p.compiledTruth ?? p.compiled_truth }
          : {}),
        ...((p.timelineEntry ?? p.timeline_entry) !== undefined
          ? { timelineEntry: p.timelineEntry ?? p.timeline_entry }
          : {}),
        ...((p.appendTimeline ?? p.append_timeline) !== undefined
          ? { appendTimeline: p.appendTimeline ?? p.append_timeline }
          : {}),
        ...(p.wikilinks !== undefined ? { wikilinks: p.wikilinks } : {}),
        ...(p.sensitivity !== undefined ? { sensitivity: p.sensitivity } : {}),
        ...((p.sourceRef ?? p.source_ref) !== undefined
          ? { sourceRef: p.sourceRef ?? p.source_ref }
          : {}),
      }))
      try {
        const dreamRes = await deps.dreamEngine.runDream({
          owner,
          triggerKind,
          brain: parsed.data.brain,
          consolidations,
          nowMs,
        })
        reply(res, runDream, {
          dream_run: dreamRes.run ?? null,
          skipped: dreamRes.skipped,
          ...(dreamRes.reason ? { reason: dreamRes.reason } : {}),
          ...(dreamRes.briefLine ? { brief_line: dreamRes.briefLine } : {}),
        })
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        if (/^I6 write gate blocked|^Loophole 6 blocked/u.test(msg)) {
          respond(res, 403, { error: msg, invariant: msg.startsWith('I6') ? 'I6' : 'I3' })
          return true
        }
        throw error
      }
      return true
    }
    if (path.length === 5 && path[3] === 'claims' && path[4] && req.method === 'PATCH') {
      if (!auth.isOwnerToken || resolveRequestProvenance(req, auth).untrusted) {
        respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
        return true
      }
      if (isMemorySystemPaused(deps.store, owner).paused) {
        respond(res, 409, { error: 'Memory is paused by owner', code: 'memory_paused' })
        return true
      }
      if (!deps.memoryRouter) { respond(res, 503, { error: 'MemoryRouter is unavailable' }); return true }
      const parsed = claimPatchSchema.safeParse(await readJson(req))
      if (!parsed.success) throw new ApiError(400, 'Invalid claim patch')
      let updated: KbClaimRecord | null
      try {
        updated = editClaimControl({
          owner,
          claimId: path[4],
          claims: deps.memoryRouter.claims,
          patch: {
            ...(parsed.data.value !== undefined ? { value: parsed.data.value } : {}),
            ...(parsed.data.qualifier !== undefined ? { qualifier: parsed.data.qualifier } : {}),
            ...(parsed.data.status !== undefined ? { status: parsed.data.status as ClaimStatus } : {}),
            ...(parsed.data.confidence !== undefined ? { confidence: parsed.data.confidence } : {}),
          },
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (msg.includes('Loophole 6') || msg.includes('secret')) throw new ApiError(422, msg)
        throw err
      }
      if (!updated) { respond(res, 404, { error: 'Claim not found' }); return true }
      deps.memoryRouter.markGraphDirty(updated.brain)
      await deps.memoryRouter.pages.publish(owner)
      respond(res, 200, { claim: updated })
      return true
    }
    if (path.length === 4 && path[3] === 'inspect' && req.method === 'GET') {
      if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
      if (!deps.memoryRouter) { respond(res, 503, { error: 'MemoryRouter is unavailable' }); return true }
      const prov = resolveRequestProvenance(req, auth)
      const limitRaw = Number(url.searchParams.get('limit') ?? 100)
      const inspected = await deps.memoryRouter.inspectMemory(owner, {
        includePrivate: !prov.untrusted,
        limit: Number.isFinite(limitRaw) ? limitRaw : 100,
      })
      respond(res, 200, inspected)
      return true
    }
    if (path.length === 4 && path[3] === 'forget' && req.method === 'POST') {
      if (!auth.isOwnerToken || resolveRequestProvenance(req, auth).untrusted) {
        respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
        return true
      }
      if (isMemorySystemPaused(deps.store, owner).paused) {
        respond(res, 409, { error: 'Memory is paused by owner', code: 'memory_paused' })
        return true
      }
      if (!deps.memoryRouter) { respond(res, 503, { error: 'MemoryRouter is unavailable' }); return true }
      const parsed = forgetBodySchema.safeParse(await readJson(req))
      if (!parsed.success) throw new ApiError(400, 'Invalid forget payload')
      try {
        const forgot = await deps.memoryRouter.cascadingForget({
          owner,
          ...parsed.data,
          nowMs,
        })
        await deps.memoryRouter.pages.publish(owner)
        respond(res, 200, forgot)
      } catch (err) {
        if (err instanceof Error && /Cross-owner/iu.test(err.message)) {
          respond(res, 403, { error: err.message })
          return true
        }
        throw err
      }
      return true
    }
    if (path.length === 4 && path[3] === 'import' && req.method === 'POST') {
      if (!auth.isOwnerToken || resolveRequestProvenance(req, auth).untrusted) {
        respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
        return true
      }
      if (isMemorySystemPaused(deps.store, owner).paused) {
        respond(res, 409, { error: 'Memory is paused by owner', code: 'memory_paused' })
        return true
      }
      if (!deps.memoryRouter) { respond(res, 503, { error: 'MemoryRouter is unavailable' }); return true }
      const parsed = importBodySchema.safeParse(await readJson(req, 12 * 1024 * 1024))
      if (!parsed.success) throw new ApiError(400, 'Invalid import payload')
      const imported = await deps.memoryRouter.importMemories({
        owner,
        format: parsed.data.format,
        payload: parsed.data.payload,
        targetBrain: parsed.data.targetBrain,
        allowPrivate: parsed.data.allowPrivate,
        nowMs,
      })
      respond(res, 200, imported)
      return true
    }
    if (path.length === 4 && path[3] === 'styles') {
      if (!auth.isOwnerToken || resolveRequestProvenance(req, auth).untrusted) {
        respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
        return true
      }
      if (!deps.memoryRouter) { respond(res, 503, { error: 'MemoryRouter is unavailable' }); return true }
      if (req.method === 'GET') {
        const rawKind = url.searchParams.get('scopeKind')
        const scopeKind = rawKind === 'global' || rawKind === 'channel' || rawKind === 'session' ? rawKind : undefined
        const scopeId = url.searchParams.get('scopeId') ?? undefined
        respond(res, 200, {
          items: deps.memoryRouter.listSpeakingStyles(owner, { scopeKind, scopeId, includePrivate: true }),
        })
        return true
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        if (isMemorySystemPaused(deps.store, owner).paused) {
          respond(res, 409, { error: 'Memory is paused by owner', code: 'memory_paused' })
          return true
        }
        const parsed = speakingStylePutSchema.safeParse(await readJson(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid speaking style payload')
        const style = deps.memoryRouter.upsertSpeakingStyle({
          owner,
          ...parsed.data,
          nowMs,
        })
        respond(res, 200, { style })
        return true
      }
      respond(res, 405, { error: 'Method not allowed' })
      return true
    }
    if (path.length === 5 && path[3] === 'dream' && path[4] === 'catchup' && req.method === 'POST') {
      if (!auth.isOwnerToken || resolveRequestProvenance(req, auth).untrusted) {
        respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
        return true
      }
      if (!deps.dreamEngine) {
        respond(res, 503, { error: 'DreamEngine is not configured on this host' })
        return true
      }
      const catchup = await deps.dreamEngine.runWakeOrOverdueCatchUp({ owner, nowMs })
      respond(res, 200, catchup)
      return true
    }
    if (path.length === 5 && path[4] === 'undo' && path[3]) {
      if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      const body = await readJsonOptional(req)
      const provenance = provenanceSchema.optional().safeParse(
        body && typeof body === 'object' && 'provenance' in body ? body.provenance : undefined,
      )
      if (!provenance.success || resolveRequestProvenance(req, auth, provenance.data).untrusted) {
        throw new ApiError(403, 'Only the local owner can undo memory changes')
      }
      if (isMemorySystemPaused(deps.store, owner).paused) {
        respond(res, 409, { error: 'Memory is paused by owner', code: 'memory_paused' })
        return true
      }
      const record = deps.memoryRouter
        ? deps.memoryRouter.undoCompatMemory(owner, path[3], nowMs)
        : deps.store.ownerMemory.undoMemory(owner, path[3], nowMs)
      if (!record) { respond(res, 404, { error: 'Memory record not found' }); return true }
      await deps.memoryRouter?.pages.settled()
      reply(res, undoMemory, { record })
      return true
    }
    respond(res, req.method === 'GET' || req.method === 'POST' ? 404 : 405, {
      error: req.method === 'GET' || req.method === 'POST' ? 'Not found' : 'Method not allowed',
    })
    return true
  }

  return false
}
