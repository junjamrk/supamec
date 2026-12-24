import type { IncomingMessage, ServerResponse } from 'node:http'
import { reply, type RouteResponse } from '../contract.ts'
import { normalizeApiPresenceSnapshot } from '../schemas.ts'
import {
  captureWindow, disablePack, enablePack, getDesk, getFunnel, getLatestDigest, getObservePanel, getPresence, listMutes, listPacks,
  receiveWebhook, reloadPack, sendDeskFeedback, sendFunnelFeedback, undoMute, updatePresence,
} from './desk.contract.ts'
import { hasIndependentVerificationReceipt } from '../../chief/intent-router.ts'
import { buildFunnelView } from '../../derive/funnel.ts'
import type { ScenarioPack } from '../../pack-ports.ts'
import { buildDeskView } from '../../personal/ledger.ts'
import { verifyWebhookRequest } from '../../security/webhook.ts'
import { buildGradedDigest, type DigestSlot } from '../../proactivity/engine.ts'
import { classifyDeskFeedbackPositive } from '../../proactivity/attention.ts'
import { updatePresenceSnapshot } from '../../proactivity/live.ts'
import { ActiveWorkspaceSensor } from '../../proactivity/workspace-sensor.ts'
import type { FunnelTier } from '../../storage/funnel.ts'
import {
  ApiError,
  headerValue,
  readJson,
  readRawBody,
  resolveEvolutionService,
  respond,
  type ApiRouteContext,
  type SuperAgentApiDeps,
} from '../context.ts'
import { hostTimeZone } from '../../clock.ts'
import { latestReadingBrief, ownerDigest } from '../../reading/brief.ts'

function readFunnel(deps: SuperAgentApiDeps, owner: string, now: Date, nowMs: number) {
  if (deps.ledger) {
    const mat = deps.ledger.readMaterialized(owner, now)
    return { funnel: mat.funnel, lastCheckedAt: mat.lastCheckedAt }
  }
  const midnight = new Date(now)
  midnight.setHours(0, 0, 0, 0)
  const raw = deps.store.ledger(midnight.toISOString())
  const obs = [...raw.pending_me, ...raw.waiting_other, ...raw.done_today, ...raw.life]
  const cands = deps.store.funnel.listCandidates(owner).filter(c =>
    (c.state === 'open' || c.state === 'promoted')
    && !deps.store.funnel.isMuted(owner, {
      stream: c.stream,
      ...(c.sender ? { sender: c.sender } : {}),
      ...(c.template ? { template: c.template } : {}),
    }),
  )
  const stats = deps.store.funnel.observeStats(owner)
  return { funnel: buildFunnelView(obs, cands, nowMs, stats.sensitivityBlocked, deps.store.context.packRegistry.allUrgentCategories()), lastCheckedAt: null }
}

function upsertPresenceCurrentRow(
  deps: SuperAgentApiDeps,
  snap: ReturnType<typeof normalizeApiPresenceSnapshot>,
): void {
  try {
    deps.store.ops.upsertPresenceCurrent(snap)
  } catch {
    // non-fatal if table absent
  }
}

export async function handleWebhookRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: readonly string[],
  deps: SuperAgentApiDeps,
): Promise<boolean> {
  if (path.length !== 4 || !path[3]) {
    respond(res, 404, { error: 'Not found' })
    return true
  }
  if (req.method !== 'POST') {
    respond(res, 405, { error: 'Method not allowed' })
    return true
  }
  const packId = path[3]
  const secret = deps.webhookSecrets?.[packId]
  const runtime = deps.store.context.services.inboxSourceRuntime
  const declared = secret ? undefined : runtime?.registry.get(runtime.owner, packId)
  if (runtime && declared?.enabled && declared.declaration.transport === 'webhook') {
    const result = runtime.genericDrivers.ingestHmacWebhook({
      owner: runtime.owner, sourceId: packId, rawBody: await readRawBody(req),
      signatureHeader: headerValue(req.headers['x-mec-signature']) ?? headerValue(req.headers['x-webhook-signature']) ?? headerValue(req.headers['x-hub-signature-256']),
      deliveryId: headerValue(req.headers['x-mec-event-id']) ?? headerValue(req.headers['x-webhook-id']) ?? headerValue(req.headers['x-github-delivery']),
    })
    respond(res, result.ok ? 200 : result.reason === 'invalid_json' || result.reason === 'invalid_item' ? 400 : 401, result.ok ? { ok: true, items: result.outcomes?.length ?? 0 } : { error: 'Webhook rejected', reason: result.reason })
    return true
  }
  if (!secret) {
    respond(res, 404, { error: `Unknown webhook pack '${packId}'` })
    return true
  }
  try {
    const rawBody = await readRawBody(req)
    const sigHeader = headerValue(req.headers['x-mec-signature']) ?? headerValue(req.headers['x-webhook-signature'])
    const tsHeader = headerValue(req.headers['x-mec-timestamp']) ?? headerValue(req.headers['x-webhook-timestamp'])
    const eventId = headerValue(req.headers['x-mec-event-id']) ?? headerValue(req.headers['x-webhook-id'])
    const verified = verifyWebhookRequest({
      secret,
      rawBody,
      signatureHeader: sigHeader,
      timestampHeader: tsHeader,
      eventId,
      nowMs: deps.clock.now().getTime(),
      deduplicator: deps.webhookDeduplicator,
    })
    if (!verified.ok) {
      const status = verified.reason === 'duplicate_replay' ? 409 : 401
      respond(res, status, { error: 'Webhook verification failed', reason: verified.reason })
      return true
    }
    let payload: unknown = {}
    if (rawBody.trim().length > 0) {
      try {
        payload = JSON.parse(rawBody)
      } catch {
        respond(res, 400, { error: 'Invalid webhook JSON payload' })
        return true
      }
    }
    const outcome = deps.onWebhookEvent ? await deps.onWebhookEvent(packId, payload, req.headers, verified.bodyHash!) : undefined
    reply(res, receiveWebhook, {
      ok: true,
      pack_id: packId,
      body_hash: verified.bodyHash!,
      ...(outcome !== undefined ? { outcome } : {}),
    })
    return true
  } catch (error) {
    if (error instanceof ApiError) {
      respond(res, error.status, { error: error.message })
      return true
    }
    throw error
  }
}

export async function handleDeskRoutes(resource: string, ctx: ApiRouteContext): Promise<boolean> {
  const { req, res, path, url, deps, auth, owner, now, nowMs } = ctx

  if (resource === 'desk') {
    if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
    if (path.length === 4 && path[3] === 'feedback') {
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      const parsed = sendDeskFeedback.spec.body.safeParse(await readJson(req))
      if (!parsed.success) throw new ApiError(400, 'Invalid desk feedback payload')
      const d = parsed.data
      const positive = classifyDeskFeedbackPositive(d.action) ?? (d.action === 'promote')
      const sampleId = deps.attentionEngine?.recordCalibrationSample(owner, positive, {
        ...(d.scopeKey ? { scopeKey: d.scopeKey } : {}),
        ...(d.ref ? { ref: d.ref } : {}),
        ...(d.category ? { category: d.category } : {}),
        ...(d.senderId ? { senderId: d.senderId } : {}),
        ...(d.appContext ? { appContext: d.appContext } : {}),
        ...(d.note ? { note: d.note } : {}),
        action: d.action,
        nowMs,
      }) ?? null
      if (!positive && d.dwellMs !== undefined && d.dwellMs < 2500) {
        resolveEvolutionService(deps, owner).enqueueQuickDismissal({
          owner,
          scopeKey: d.scopeKey ?? d.ref ?? 'owner',
          ...(d.ref ? { ref: d.ref } : {}),
          ...(d.ruleId ? { ruleId: d.ruleId } : {}),
          ...(d.category ? { category: d.category } : {}),
          dwellMs: d.dwellMs,
          ...(d.note ? { note: d.note } : {}),
          nowMs,
        })
      }
      reply(res, sendDeskFeedback, {
        ok: true,
        action: d.action,
        positive,
        sampleId,
        calibration: deps.attentionEngine?.getCalibrationStatus(owner, nowMs) ?? null,
      })
      return true
    }
    if (path.length !== 3) { respond(res, 404, { error: 'Not found' }); return true }
    if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
    const SLOW_TAIL_LABEL_RE = /\[慢源超时已收敛:\s*([^\]]+)\]/u
    const extractSlowLabel = (text: unknown): string | undefined => {
      if (typeof text !== 'string' || !text.trim()) return undefined
      const m = SLOW_TAIL_LABEL_RE.exec(text)
      return m ? `慢源超时已收敛: ${m[1]!.trim()}` : undefined
    }
    const resolveLinkedRunId = (c: Record<string, unknown>): string | undefined => {
      if (typeof c.runId === 'string' && c.runId.trim()) return c.runId.trim()
      if (typeof c.entityKey === 'string' && c.entityKey.startsWith('harness:')) {
        const parts = c.entityKey.split(':')
        if (parts[1]?.trim()) return parts[1].trim()
      }
      if (Array.isArray(c.items)) {
        for (const it of c.items) {
          if (!it || typeof it !== 'object') continue
          const item = it as Record<string, unknown>
          if (typeof item.runId === 'string' && item.runId.trim()) return item.runId.trim()
          if (typeof item.sourceRef === 'string' && item.sourceRef.startsWith('harness:')) {
            const parts = item.sourceRef.split(':')
            if (parts[1]?.trim()) return parts[1].trim()
          }
        }
      }
      return undefined
    }
    const enrichDesk = <T extends Record<string, unknown>>(base: T): T => {
      const hStore = deps.harness?.store ?? deps.store.harness
      const runBadgeCache = new Map<string, { verificationBadge?: 'verifier_independent' | 'slow_tail_converged'; slowSourceLabel?: string }>()
      const getRunBadge = (runId: string) => {
        const cached = runBadgeCache.get(runId)
        if (cached) return cached
        const hasIndependent = hasIndependentVerificationReceipt(hStore, runId)
        let slowLabel: string | undefined
        if (!hasIndependent) {
          for (const t of hStore.listTasks(runId)) {
            slowLabel = extractSlowLabel(t.resultSummary)
            if (slowLabel) break
          }
          if (!slowLabel) {
            for (const ev of hStore.listEvents(runId, { limit: 50 })) {
              const p = ev.payload && typeof ev.payload === 'object' ? ev.payload as Record<string, unknown> : null
              slowLabel = (typeof p?.slowSourceLabel === 'string' && p.slowSourceLabel.trim() ? p.slowSourceLabel.trim() : undefined)
                ?? extractSlowLabel(p?.summary ?? p?.reason)
              if (slowLabel) break
            }
          }
        }
        const entry: { verificationBadge?: 'verifier_independent' | 'slow_tail_converged'; slowSourceLabel?: string } = {
          ...(hasIndependent ? { verificationBadge: 'verifier_independent' as const } : slowLabel ? { verificationBadge: 'slow_tail_converged' as const } : {}),
          ...(slowLabel ? { slowSourceLabel: slowLabel } : {}),
        }
        runBadgeCache.set(runId, entry)
        return entry
      }
      const bridge = deps.perceptionBridge ?? deps.store.context.services.perceptionBridge
      const pStats = bridge?.getPerceptionStats(owner)
      const includePerception = url.searchParams.get('includePerception') === '1'
      const attachPerception = Boolean(
        bridge && pStats && (includePerception || pStats.totalIngestedCount > 0 || Boolean(pStats.releaseBoundary)),
      )
      const mapCards = (cards: unknown): unknown => !Array.isArray(cards) ? cards : cards.map((card) => {
        if (!card || typeof card !== 'object') return card
        const c = card as Record<string, unknown>
        const linkedRunId = resolveLinkedRunId(c)
        const runMeta = linkedRunId ? getRunBadge(linkedRunId) : undefined
        const existingBadge = typeof c.verificationBadge === 'string' && c.verificationBadge.trim()
          ? c.verificationBadge.trim()
          : undefined
        const slowSourceLabel = (typeof c.slowSourceLabel === 'string' && c.slowSourceLabel.trim() ? c.slowSourceLabel.trim() : undefined)
          ?? runMeta?.slowSourceLabel
          ?? extractSlowLabel(c.reason ?? c.title)
        const badge = runMeta?.verificationBadge
          ?? existingBadge
          ?? (slowSourceLabel ? 'slow_tail_converged' : undefined)
          ?? (attachPerception ? (c.replyStatus === 'verified' ? 'verified' : c.replyStatus === 'unverified' ? 'unverified' : undefined) : undefined)
        return {
          ...c,
          ...(badge ? { verificationBadge: badge } : {}),
          ...(slowSourceLabel ? { slowSourceLabel } : {}),
        }
      })
      return {
        ...base,
        pending_me: mapCards(base.pending_me),
        waiting_other: mapCards(base.waiting_other),
        ...(attachPerception && pStats ? {
          perceptionStats: {
            phaticCollapsedCount: pStats.phaticCollapsedCount,
            stateLabel: pStats.stateLabel,
            totalIngestedCount: pStats.totalIngestedCount,
            deterministicRatio: pStats.deterministicRatio,
          },
          ...(pStats.releaseBoundary ? { releaseBoundary: pStats.releaseBoundary } : {}),
        } : {}),
      }
    }
    if (deps.ledger) {
      reply(res, getDesk, enrichDesk(deps.ledger.readDesk(owner, now)))
      return true
    }
    const midnight = new Date(now)
    midnight.setHours(0, 0, 0, 0)
    const raw = deps.store.ledger(midnight.toISOString())
    const obs = [...raw.pending_me, ...raw.waiting_other, ...raw.done_today, ...raw.life]
    const cands = deps.store.funnel.listCandidates(owner).filter(c =>
      (c.state === 'open' || c.state === 'promoted')
      && !deps.store.funnel.isMuted(owner, {
        stream: c.stream,
        ...(c.sender ? { sender: c.sender } : {}),
        ...(c.template ? { template: c.template } : {}),
      }),
    )
    const stats = deps.store.funnel.observeStats(owner)
    const funnel = buildFunnelView(obs, cands, nowMs, stats.sensitivityBlocked, deps.store.context.packRegistry.allUrgentCategories())
    const desk = buildDeskView(deps.store, owner, {
      groups: {
        snoozed: [],
        pending_me: raw.pending_me.map(o => ({ ...o, owner, project: 'default', sourceTitle: { zh: '', en: '' } })),
        waiting_other: raw.waiting_other.map(o => ({ ...o, owner, project: 'default', sourceTitle: { zh: '', en: '' } })),
        done_today: raw.done_today.map(o => ({ ...o, owner, project: 'default', sourceTitle: { zh: '', en: '' } })),
        life: raw.life.map(o => ({ ...o, owner, project: 'default', sourceTitle: { zh: '', en: '' } })),
      },
      ignored: [],
      funnel: funnel as unknown as Parameters<typeof buildDeskView>[2]['funnel'],
    })
    reply(res, getDesk, enrichDesk(desk))
    return true
  }

  if (resource === 'funnel') {
    if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
    if (path.length === 3) {
      if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
      const { funnel, lastCheckedAt } = readFunnel(deps, owner, now, nowMs)
      reply(res, getFunnel, {
        ...funnel,
        asOf: now.toISOString(),
        lastCheckedAt,
        pureRead: true,
        gaps: deps.store.allGaps(),
        observeStats: deps.store.funnel.observeStats(owner),
        deadLetters: deps.store.funnel.listDeadLetters().length,
        unrecognizedTemplates: deps.cardRouter?.unrecognizedTop(20) ?? [],
      })
      return true
    }
    if (path.length === 5 && path[4] === 'feedback' && path[3]) {
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      const parsed = sendFunnelFeedback.spec.body.safeParse(await readJson(req))
      if (!parsed.success) throw new ApiError(400, 'Invalid feedback action')
      const result = deps.store.funnel.applyCandidateFeedback(owner, path[3], parsed.data.action, nowMs)
      if (!result) { respond(res, 404, { error: 'Candidate not found' }); return true }
      const positive = classifyDeskFeedbackPositive(parsed.data.action)
      if (positive !== null) {
        deps.attentionEngine?.recordCalibrationSample(owner, positive, {
          scopeKey: result.candidate.stream,
          ref: result.candidate.id,
          category: result.candidate.sourceKind,
          ...(result.candidate.sender ? { senderId: result.candidate.sender } : {}),
          action: parsed.data.action,
          nowMs,
        })
      }
      reply(res, sendFunnelFeedback, result)
      return true
    }
    respond(res, 404, { error: 'Not found' })
    return true
  }

  if (resource === 'mutes') {
    if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
    if (path.length === 3) {
      if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
      const activeOnly = url.searchParams.get('all') !== '1'
      reply(res, listMutes, { items: deps.store.funnel.listMutes(owner, activeOnly) })
      return true
    }
    if (path.length === 5 && path[4] === 'undo' && path[3]) {
      if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      const undone = deps.store.funnel.undoMute(owner, path[3], nowMs)
      if (!undone) { respond(res, 404, { error: 'Mute rule not found' }); return true }
      reply(res, undoMute, { mute: undone })
      return true
    }
    respond(res, 404, { error: 'Not found' })
    return true
  }

  if (resource === 'observe') {
    if (!auth.isOwnerToken) {
      respond(res, 403, { error: 'Owner token required for observe panel', code: 'owner_token_required' })
      return true
    }
    if (path.length !== 3) { respond(res, 404, { error: 'Not found' }); return true }
    if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
    const rawTier = url.searchParams.get('tier')
    const tier = rawTier && ['L0', 'L1', 'L2', 'L3'].includes(rawTier) ? rawTier as FunnelTier : undefined
    const limit = Number(url.searchParams.get('limit') ?? 100)
    const blockedOnly = url.searchParams.get('blocked') === '1'
    reply(res, getObservePanel, {
      stats: deps.store.funnel.observeStats(owner),
      items: deps.store.funnel.listObserve(owner, {
        tier,
        limit: Number.isFinite(limit) ? limit : 100,
        blockedOnly,
      }),
      deadLetters: deps.store.funnel.listDeadLetters(),
      unrecognizedTemplates: deps.cardRouter?.unrecognizedTop(20) ?? [],
    })
    return true
  }

  if (resource === 'digest') {
    if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
    if (path.length === 4 && path[3] === 'latest') {
      if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
      const rawSlot = url.searchParams.get('slot')
      const slot = rawSlot && ['morning', 'noon', 'evening'].includes(rawSlot) ? rawSlot as DigestSlot : undefined
      const timeZone = url.searchParams.get('tz') || deps.timeZone
      const { funnel } = readFunnel(deps, owner, now, nowMs)
      const graded = buildGradedDigest(deps.store, owner, now, funnel, { slot, timeZone })
      const reading = latestReadingBrief(deps, owner, nowMs)
      if (deps.briefingService) {
        const emitted = deps.briefingService.emit({
          store: deps.store,
          owner,
          now,
          funnel,
          ...(slot ? { slot } : {}),
          trigger: 'manual',
          timeZone: timeZone ?? hostTimeZone(),
          attentionEngine: deps.attentionEngine,
        })
        reply(res, getLatestDigest, ownerDigest(graded, reading, emitted.briefing))
        return true
      }
      reply(res, getLatestDigest, ownerDigest(graded, reading))
      return true
    }
    respond(res, 404, { error: 'Not found' })
    return true
  }

  if (resource === 'packs') {
    const formatPackSummary = (pack: ScenarioPack, enabled: boolean) => ({
      id: pack.id,
      displayName: pack.displayName,
      trust: pack.manifest?.trust ?? 'trusted-worker' as const,
      version: pack.version,
      description: pack.description,
      enabled,
      channels: pack.channels ?? [],
      categories: pack.categories ?? [],
      toolCount: pack.tools?.length ?? 0,
      presetCount: pack.agentPresets?.length ?? 0,
      hasWebhook: typeof pack.handleWebhookEvent === 'function',
      uiLabels: pack.uiLabels ?? {},
    })

    if (path.length === 3 && req.method === 'GET') {
      const activePacks = deps.packRegistry?.list().filter(pack => !deps.appMarket?.owns(pack)) ?? []
      const activeById = new Map(activePacks.map(p => [p.id, p]))
      const items = activePacks.map(pack => formatPackSummary(pack, true))
      const available: Array<ReturnType<typeof formatPackSummary>> = [...items]
      for (const candidateId of deps.packRegistry?.catalog?.builtinIds ?? []) {
        if (activeById.has(candidateId)) continue
        const loaded = deps.packRegistry?.loadBuiltin(candidateId)
        if (loaded) available.push(formatPackSummary(loaded, false))
      }
      reply(res, listPacks, { items, available })
      return true
    }

    if (path.length === 5 && path[3] && (path[4] === 'enable' || path[4] === 'disable' || path[4] === 'reload') && req.method === 'POST') {
      if (!auth.isOwnerToken) {
        respond(res, 403, { error: 'Owner token required to toggle scenario packs', code: 'owner_token_required' })
        return true
      }
      if (!deps.packRegistry) {
        respond(res, 503, { error: 'ScenarioPackRegistry is not configured on this host' })
        return true
      }
      const packId = path[3]
      const action = path[4]
      const selected = deps.packRegistry.get(packId)
      if (selected && deps.appMarket?.owns(selected)) {
        respond(res, 409, { error: 'Manage this application through the application catalog' })
        return true
      }
      const runtime = deps.packRegistry.runtime
      if (!runtime) {
        respond(res, 503, { error: 'Pack runtime is unavailable on this host' })
        return true
      }
      if (action === 'disable' && !deps.packRegistry.get(packId)) {
        respond(res, 404, { error: 'Scenario pack is not active' })
        return true
      }
      try {
        const result = await runtime.change(packId, action)
        const active = deps.packRegistry.get(packId)
        const changed: RouteResponse<typeof enablePack> = { ok: true, id: packId, ...result,
          ...(active ? { pack: formatPackSummary(active, true) } : {}) }
        if (result.restartRequired) respond(res, 202, changed)
        else reply(res, action === 'enable' ? enablePack : action === 'disable' ? disablePack : reloadPack, changed)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        respond(res, message.startsWith('Scenario pack unavailable') ? 404 : 409, { error: message })
      }
      return true
    }

    respond(res, path.length === 3 ? 405 : 404, { error: path.length === 3 ? 'Method not allowed' : 'Not found' })
    return true
  }

  if (resource === 'presence') {
    if (path.length === 4 && path[3] === 'window-capture') {
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
      const parsed = captureWindow.spec.body.safeParse(await readJson(req))
      if (!parsed.success) throw new ApiError(400, 'Invalid window capture payload')
      const d = parsed.data
      const requestId = (d.requestId ?? d.request_id)!
      const sensor = deps.store.context.services.workspaceSensor
      const matched = sensor ? sensor.resolveWindowCapture(owner, {
        requestId,
        ok: d.ok,
        appName: d.appName ?? d.app_name,
        windowTitle: d.windowTitle ?? d.window_title,
        repoPath: d.repoPath ?? d.repo_path,
        gitBranch: d.gitBranch ?? d.git_branch,
        ocrTextSnippet: d.ocrTextSnippet ?? d.ocr_text_snippet,
        imageBase64: d.imageBase64 ?? d.image_base64,
        error: d.error,
      }) : false
      reply(res, captureWindow, { ok: true, matched, requestId })
      return true
    }
    if (path.length !== 3) { respond(res, 404, { error: 'Not found' }); return true }
    let sensor = deps.store.context.services.workspaceSensor
    if (!sensor) {
      sensor = new ActiveWorkspaceSensor({ sensitiveApps: () => deps.store.context.packRegistry.allSensitiveAppNames(), hookBus: deps.hookBus })
      deps.store.context.services.workspaceSensor = sensor
    }
    if (req.method === 'GET') {
      const tracked = deps.frontAppTracker?.presence()
      const cached = deps.store.context.services.presence.get(owner)
      const latestLocal = tracked?.owner === owner && (!cached || tracked.updatedAt >= cached.updatedAt) ? tracked : cached
      const snapshot = deps.attentionEngine?.getLatestPresenceSnapshot(owner) ?? latestLocal ?? null
      const workspace = sensor.getLatest(owner)
      const deliveryTarget = deps.attentionEngine?.selectDeliveryTarget(owner, undefined, nowMs) ?? 'remote'
      reply(res, getPresence, { snapshot, ...(workspace ? { workspace } : {}), delivery_target: deliveryTarget })
      return true
    }
    if (req.method === 'POST') {
      if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
      const parsed = updatePresence.spec.body.safeParse(await readJson(req))
      if (!parsed.success) throw new ApiError(400, 'Invalid presence payload')
      const normalized = normalizeApiPresenceSnapshot(owner, parsed.data, nowMs)
      upsertPresenceCurrentRow(deps, normalized)
      const workspace = sensor.ingestPresence(owner, normalized)
      const snapshot = updatePresenceSnapshot(
        owner,
        {
          frontApp: normalized.frontApp,
          focus: normalized.focus,
          idleSeconds: normalized.idleSeconds,
          locked: normalized.locked,
          inMeeting: normalized.inMeeting,
          micActive: normalized.micActive,
          charging: normalized.charging,
          batteryPercent: normalized.batteryPercent,
          canNotify: normalized.canNotify,
          canNotifyAt: normalized.canNotifyAt,
          updatedAt: normalized.updatedAt,
          source: normalized.source,
        },
        {
          nowMs: normalized.updatedAt,
          attentionEngine: deps.attentionEngine,
          tracker: deps.frontAppTracker,
        },
      )
      deps.store.context.services.presence.set(owner, snapshot)
      const bridgePresence = await (deps.perceptionBridge ?? deps.store.context.services.perceptionBridge)?.recordPresence({
        owner,
        frontApp: normalized.frontApp,
        focus: normalized.focus,
        idleSeconds: normalized.idleSeconds,
        locked: normalized.locked,
        inMeeting: normalized.inMeeting,
        micActive: normalized.micActive,
        gitChanged: Boolean(parsed.data.gitChanged ?? parsed.data.git_changed),
        activeRepoPath: normalized.activeRepoPath ?? null,
        gitBranch: normalized.gitBranch ?? null,
        windowTitle: normalized.sanitizedWindowTitle ?? null,
        charging: normalized.charging,
        batteryPercent: normalized.batteryPercent,
        canNotify: normalized.canNotify,
        timestampMs: normalized.updatedAt,
        source: normalized.source,
      }).catch(() => null)
      const deliveryTarget = deps.attentionEngine?.selectDeliveryTarget(owner, snapshot, normalized.updatedAt) ?? 'remote'
      reply(res, updatePresence, {
        snapshot: {
          ...snapshot,
          ...(normalized.charging !== null ? { charging: normalized.charging } : {}),
          ...(workspace.activeRepoPath ? { activeRepoPath: workspace.activeRepoPath } : {}),
          ...(workspace.gitBranch ? { gitBranch: workspace.gitBranch } : {}),
          ...(workspace.sanitizedWindowTitle ? { sanitizedWindowTitle: workspace.sanitizedWindowTitle } : {}),
        },
        workspace,
        delivery_target: deliveryTarget,
        ...(bridgePresence?.workflowState ? { workflowState: bridgePresence.workflowState } : {}),
        ...(bridgePresence?.triggeredBoundary ? { releaseBoundary: bridgePresence.triggeredBoundary } : {}),
      })
      return true
    }
    respond(res, 405, { error: 'Method not allowed' })
    return true
  }

  return false
}
