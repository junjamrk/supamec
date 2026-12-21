import { NoteRefusedError } from '../../knowledge/assistant-notes.ts'
import { isSafeProfileField } from '../../knowledge/owner-profile.ts'
import { sessionMemory } from '../../sessions/memory.ts'
import { reply } from '../contract.ts'
import type { ClaimPredicate } from '../../knowledge/claims-store.ts'
import { formatDreamBriefSummary, type DreamPageConsolidation } from '../../knowledge/dream.ts'
import type { BrainKind } from '../../knowledge/trust.ts'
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
  deleteMemoryPage, getDreamDiff, getKbDreamDiff, getMemoryPage, getMemoryStatus, keepDream, keepKbDream, listMemory,
  listMemoryClaims, putMemoryPage, reconcileMemoryClaim, revertDream, revertKbDream, runDream, searchMemory, setMemoryPaused,
  undoMemory, writeMemory,
} from './memory.contract.ts'
import { handleProposalsAndLearningsRoutes } from './proposals.ts'

interface DreamRoutes {
  readonly diff: typeof getDreamDiff | typeof getKbDreamDiff
  readonly keep: typeof keepDream | typeof keepKbDream
  readonly revert: typeof revertDream | typeof revertKbDream
}
const memoryDreamRoutes: DreamRoutes = { diff: getDreamDiff, keep: keepDream, revert: revertDream }
const kbDreamRoutes: DreamRoutes = { diff: getKbDreamDiff, keep: keepKbDream, revert: revertKbDream }

async function handleDreamRoute(ctx: ApiRouteContext, dreamSubPath: readonly string[], routes: DreamRoutes): Promise<boolean> {
  const { req, res, deps, auth, owner, nowMs } = ctx
  if (dreamSubPath.length === 2 && dreamSubPath[1] === 'diff') {
    if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
    if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
    if (!deps.dreamEngine) {
      respond(res, 503, { error: 'DreamEngine is not configured on this host' })
      return true
    }
    try {
      const diffRes = deps.dreamEngine.getDreamDiff(owner, dreamSubPath[0]!)
      reply(res, routes.diff, {
        dream_id: diffRes.dreamId,
        brain: diffRes.brain,
        status: diffRes.status,
        pages_updated: diffRes.pagesUpdated,
        base_sha: diffRes.baseSha,
        head_sha: diffRes.headSha,
        diff_summary: diffRes.diffSummary,
        diff: diffRes.diff,
        files_changed: diffRes.filesChanged,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('not found')) {
        respond(res, 404, { error: msg })
      } else {
        throw err
      }
    }
    return true
  }
  if (dreamSubPath.length === 2 && dreamSubPath[1] === 'keep') {
    if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
    const dreamId = dreamSubPath[0]!
    const run = deps.store.knowledgeJournal.getDreamRun(owner, dreamId)
    if (!run) { respond(res, 404, { error: `Dream run not found: ${dreamId}` }); return true }
    try {
      deps.store.packKv?.set(owner, 'kb', `dream_decision:${dreamId}`, {
        decision: 'keep',
        status: run.status,
        updatedAt: nowMs,
      }, nowMs)
    } catch {
      // dream decision persistence optional
    }
    reply(res, routes.keep, { dream_id: dreamId, decision: 'keep', status: run.status })
    return true
  }
  if (dreamSubPath.length === 2 && dreamSubPath[1] === 'revert') {
    if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
    if (!deps.dreamEngine) {
      respond(res, 503, { error: 'DreamEngine is not configured on this host' })
      return true
    }
    const prov = resolveRequestProvenance(req, auth)
    if (prov.untrusted) {
      respond(res, 403, { error: 'Untrusted provenance cannot revert dream consolidation', invariant: 'I6' })
      return true
    }
    const parsed = routes.revert.spec.body.safeParse(await readJsonOptional(req))
    if (!parsed.success) throw new ApiError(400, 'Invalid dream revert payload')
    try {
      const revertRes = await deps.dreamEngine.revertDreamRun(owner, dreamSubPath[0]!, {
        reason: parsed.data.reason,
        nowMs,
      })
      reply(res, routes.revert, {
        dream_id: revertRes.run.dreamId,
        status: revertRes.run.status,
        regression_sample_path: revertRes.regressionSamplePath,
        revert_commit_sha: revertRes.revertCommitSha,
        dream_run: revertRes.run,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('not found')) {
        respond(res, 404, { error: msg })
      } else if (msg.includes('no commit to revert')) {
        respond(res, 409, { error: msg })
      } else {
        throw err
      }
    }
    return true
  }
  return false
}

export async function handleMemoryRoutes(resource: string, ctx: ApiRouteContext): Promise<boolean> {
  if (await handleProposalsAndLearningsRoutes(resource, ctx)) return true

  const { req, res, path, url, deps, auth, owner, now, nowMs } = ctx

  if (resource === 'kb') {
    if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
    if (path[3] === 'dream' && path[4] && await handleDreamRoute(ctx, path.slice(4), kbDreamRoutes)) {
      return true
    }
    respond(res, 404, { error: 'Not found' })
    return true
  }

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
      const prov = resolveRequestProvenance(req, auth, parsed.data.provenance)
      const { section, project, key, value } = parsed.data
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
        owner, section, project, key, value,
        reason: parsed.data.reason,
        sourceRef: parsed.data.sourceRef ?? prov.sourceRef ?? `${prov.sourceLabel}:http`,
        origin: 'owner_local' as const,
        at: nowMs,
      }
      const resWrite = deps.memoryRouter
        ? deps.memoryRouter.writeCompatMemory(writeInput)
        : deps.store.ownerMemory.writeMemory(writeInput)
      // The router and the perception graph share ClaimsStore. Registering the same observation
      // twice would reinforce it twice and would turn a fact into a second, unrelated decision.
      if (!profile && !deps.memoryRouter) {
        await (deps.perceptionBridge ?? deps.store.context.services.perceptionBridge)?.registerOwnerVerified({
          owner,
          brain: 'work',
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
        reply(res, searchMemory, retrieved)
        return true
      }
      respond(res, 503, { error: 'MemoryRouter is not configured on this host' })
      return true
    }
    if (path.length === 4 && path[3] === 'claims') {
      const claimsStore = deps.memoryRouter?.claims
      if (!claimsStore) {
        respond(res, 503, { error: 'MemoryRouter / ClaimsStore is not configured on this host' })
        return true
      }
      if (req.method === 'GET') {
        const prov = resolveRequestProvenance(req, auth)
        const brainParam = url.searchParams.get('brain')
        const brains: BrainKind[] = brainParam === 'private'
          ? (prov.untrusted ? [] : ['private'])
          : brainParam === 'work'
            ? ['work']
            : (prov.untrusted ? ['work'] : ['work', 'private'])
        const items = brains.length > 0
          ? claimsStore.queryActiveClaims({
              owner,
              brains,
              maxSensitivity: prov.untrusted ? 'normal' : prov.maxSensitivity,
              isExternalCaller: prov.untrusted,
              limit: 100,
            })
          : []
        reply(res, listMemoryClaims, { items })
        return true
      }
      if (req.method === 'POST') {
        const prov = resolveRequestProvenance(req, auth)
        if (prov.untrusted) {
          respond(res, 403, { error: 'Untrusted caller cannot mutate KB claims directly', invariant: 'I6' })
          return true
        }
        const parsed = reconcileMemoryClaim.spec.body.safeParse(await readJson(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid claim payload')
        const d = parsed.data
        if (d.action === 'retract') {
          const claimId = d.claim_id ?? d.claimId
          if (!claimId) throw new ApiError(400, 'claimId is required for retract')
          const retracted = claimsStore.retractClaim(owner, claimId, {
            atIso: now.toISOString(),
          })
          if (!retracted) { respond(res, 404, { error: 'Claim not found' }); return true }
          reply(res, reconcileMemoryClaim, { claim: retracted })
          return true
        }
        const subjectId = d.subject_id ?? d.subjectId
        const predicate = d.predicate as ClaimPredicate | undefined
        if (!subjectId || !predicate) {
          throw new ApiError(400, 'subjectId and predicate are required to reconcile claim')
        }
        const resolvedTrust = d.trust_tag ?? d.trustTag ?? 'owner_verified'
        const recRes = claimsStore.reconcileClaim({
          owner,
          brain: d.brain,
          subjectId,
          predicate,
          qualifier: d.qualifier,
          value: d.value ?? '',
          effect: d.effect,
          trustTag: resolvedTrust,
          sensitivity: d.sensitivity,
          occurredAt: now.toISOString(),
          recordedAt: now.toISOString(),
          sourceRef: d.source_ref ?? d.sourceRef ?? 'owner:http',
        })
        const valueText = typeof d.value === 'string' ? d.value : (d.value !== undefined ? JSON.stringify(d.value) : '')
        if (resolvedTrust === 'owner_verified' && valueText.trim()) {
          await (deps.perceptionBridge ?? deps.store.context.services.perceptionBridge)?.registerOwnerVerified({
            owner,
            brain: d.brain,
            kind: 'claim',
            subjectId,
            predicate: predicate as import('../../perception/types.ts').ClaimPredicate,
            ...(d.qualifier ? { topicKey: d.qualifier } : {}),
            value: valueText,
            sourceRef: d.source_ref ?? d.sourceRef ?? 'owner:http',
            nowMs,
          }).catch(() => {})
        }
        reply(res, reconcileMemoryClaim, recRes)
        return true
      }
      respond(res, 405, { error: 'Method not allowed' })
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
        reply(res, getMemoryPage, { page })
        return true
      }
      if (prov.untrusted) {
        respond(res, 403, { error: 'Untrusted caller cannot write or delete KB pages directly', invariant: 'I6' })
        return true
      }
      if (req.method === 'PUT') {
        const parsed = putMemoryPage.spec.body.safeParse(await readJson(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid KB page payload')
        const d = parsed.data
        const resolvedPageTrust = d.trust_tag ?? d.trustTag ?? 'owner_verified'
        const written = await activeDualBrain.writePage({
          brain,
          slug,
          title: d.title,
          compiledTruth: d.compiled_truth ?? d.compiledTruth,
          timelineEntry: d.timeline_entry ?? d.timelineEntry,
          appendTimeline: d.append_timeline ?? d.appendTimeline,
          wikilinks: d.wikilinks,
          sensitivity: d.sensitivity,
          trustTag: resolvedPageTrust,
          sourceRef: d.source_ref ?? d.sourceRef ?? `${brain}:${slug}`,
          caller: 'owner',
          commitMessage: d.commit_message ?? d.commitMessage,
          nowMs,
        })
        const truthText = (d.compiled_truth ?? d.compiledTruth ?? d.title ?? '').trim()
        if (resolvedPageTrust === 'owner_verified' && truthText) {
          await (deps.perceptionBridge ?? deps.store.context.services.perceptionBridge)?.registerOwnerVerified({
            owner,
            brain,
            kind: 'memory',
            subjectId: `${brain}:${slug}`,
            topicKey: 'page_truth',
            value: truthText.slice(0, 500),
            sourceRef: d.source_ref ?? d.sourceRef ?? `${brain}:${slug}`,
            nowMs,
          }).catch(() => {})
        }
        reply(res, putMemoryPage, { page: written })
        return true
      }
      if (req.method === 'DELETE') {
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
    if (path.length === 6 && path[3] === 'dream' && path[4] && await handleDreamRoute(ctx, path.slice(4), memoryDreamRoutes)) {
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
      const record = deps.memoryRouter
        ? deps.memoryRouter.undoCompatMemory(owner, path[3], nowMs)
        : deps.store.ownerMemory.undoMemory(owner, path[3], nowMs)
      if (!record) { respond(res, 404, { error: 'Memory record not found' }); return true }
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
