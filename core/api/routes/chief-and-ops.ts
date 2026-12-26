import { z } from 'zod'
import { handleReading } from './reading.ts'
import { handleConnections } from './connections.ts'
import { UsageLedger, usageQuery } from '../../model/usage.ts'
import { hasIndependentVerificationReceipt } from '../../chief/intent-router.ts'
import { mainSessionPrefix } from '../../chief/main-conversation.ts'
import { ChiefSpecError } from '../../chief/dispatch.ts'
import type { ChiefAskResult, ChiefStreamChunk } from '../../chief/stage-types.ts'
import type { VoiceMeetingTranscript, VoiceStreamChunkInput } from '../../pack-ports.ts'
import {
  mcpServerUpsertRequest,
  policyElevationGrantRequest,
} from '../schemas.ts'
import { LOGICAL_MODEL_ROLES, ModelRouter } from '../../model/router.ts'
import { RuntimeSandboxError } from '../../runtime/sandbox-error.ts'
import { resolveStateDir } from '../../storage/paths.ts'
import { openEventStream, reply } from '../contract.ts'
import {
  ApiError, headerValue, readJson, readJsonOptional,
  resolveRequestProvenance, respond, type ApiRouteContext, type SuperAgentApiDeps,
} from '../context.ts'
import {
  askChief,
  deleteMcpServer, grantPolicyElevation,
  ingestVoiceTranscript, listMcpServers, listModelUsage, listModelProviders,
  reloadModelProviders,
  streamVoiceChunk, upsertMcpServer,
} from './chief-and-ops.contract.ts'
import { handleRoutines } from './routines.ts'
import type { Ref } from '../../domain.ts'
import { sessionDirectory } from '../../sessions/providers.ts'

/** A stream chunk framed under its own type; the data repeats the type. */
type ChiefStreamFrame = { [K in ChiefStreamChunk['type']]: { type: K, data: Extract<ChiefStreamChunk, { type: K }> } }[ChiefStreamChunk['type']]

/** The chat behind a selected session. A muted or vanished one adds nothing to the question. */
async function selectedChat(deps: SuperAgentApiDeps, owner: string, id: string) {
  const entry = (await sessionDirectory(deps, owner)).get(id)
  if (!entry || entry.record.muted || (entry.seed.kind !== 'person' && entry.seed.kind !== 'group')) return undefined
  const { kind, streams, authors } = entry.seed
  return {
    stream: streams.find((stream): stream is Ref => stream.startsWith('ref:')),
    // In a group nobody is the counterpart.
    counterpart: kind === 'person' ? authors[0] : undefined,
  }
}

function resolveApiModelRouters(deps: SuperAgentApiDeps): ModelRouter[] {
  const collected = new Set<ModelRouter>([
    ...(deps.modelRouter ? [deps.modelRouter] : []),
    ...Object.values(deps.modelRouters ?? {}).filter((r): r is ModelRouter => Boolean(r)),
  ])
  if (collected.size === 0) {
    const router = deps.store.context.services.modelRouter
      ?? new ModelRouter({
        role: 'chief',
        stateDir: deps.paths?.stateDir ?? resolveStateDir(),
        getUsage: () => deps.store.context.services.usage,
        getPrograms: () => deps.store.context.services.programs,
        modelPresets: () => deps.store.context.packRegistry.modelRoutingPresets(),
      })
    deps.store.context.services.modelRouter = router
    collected.add(router)
  }
  return [...collected]
}

function enrichChiefAskResult(answer: ChiefAskResult, deps: SuperAgentApiDeps): ChiefAskResult {
  const runId = typeof answer.runId === 'string' ? answer.runId : undefined
  const validation = answer.validation as { outcome?: string; violations?: ReadonlyArray<{ code?: string }> } | undefined
  const missingVerif = validation?.outcome === 'degraded'
    && Boolean(validation.violations?.some(v => v.code === 'missing_independent_verification'))
  let { verificationBadge } = answer
  if (!verificationBadge && runId && !missingVerif) {
    const hStore = deps.harness?.store ?? deps.store.harness
    if (hasIndependentVerificationReceipt(hStore, runId)) verificationBadge = 'verifier_independent'
  }
  return {
    ...answer,
    ...(verificationBadge ? { verificationBadge } : {}),
  }
}

export async function handleChiefAndOpsRoutes(resource: string, ctx: ApiRouteContext): Promise<boolean> {
  const { req, res, path, url, deps, auth, owner, now, nowMs } = ctx

  if (resource === 'voice') {
    if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
    const voiceEnabled = Boolean(deps.packRegistry?.voiceCapability()) || Boolean(deps.voiceService)
    if (!voiceEnabled) { respond(res, 404, { error: 'Voice pack is not enabled' }); return true }
    if (path.length === 4 && path[3] === 'stream') {
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      if (!deps.voiceService) { respond(res, 503, { error: 'VoicePackService is not configured on this host' }); return true }
      const raw = await readJson(req)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ApiError(400, 'Invalid voice stream payload')
      const obj = raw as Record<string, unknown>
      const meetingId = typeof obj.meetingId === 'string' ? obj.meetingId.trim() : typeof obj.meeting_id === 'string' ? obj.meeting_id.trim() : ''
      const track = obj.track === 'self' || obj.track === 'remote' ? obj.track : null
      const text = typeof obj.text === 'string' ? obj.text : ''
      if (!meetingId || !track || !text.trim()) throw new ApiError(400, 'Expected meetingId, track (self|remote), and non-empty text')
      const chunk: VoiceStreamChunkInput = {
        owner: typeof obj.owner === 'string' && obj.owner.trim() ? obj.owner : owner,
        meetingId,
        track,
        text,
        startMs: typeof obj.startMs === 'number' ? obj.startMs : typeof obj.start_ms === 'number' ? obj.start_ms : nowMs,
        ...(typeof obj.endMs === 'number' ? { endMs: obj.endMs } : typeof obj.end_ms === 'number' ? { endMs: obj.end_ms } : {}),
        ...(typeof obj.speaker === 'string' && obj.speaker.trim() ? { speaker: obj.speaker } : {}),
        ...(typeof obj.title === 'string' && obj.title.trim() ? { title: obj.title } : {}),
        ...(typeof obj.selfSpeaker === 'string' && obj.selfSpeaker.trim() ? { selfSpeaker: obj.selfSpeaker } : {}),
        ...(typeof obj.startedAtIso === 'string' && obj.startedAtIso.trim() ? { startedAtIso: obj.startedAtIso.trim() } : typeof obj.started_at_iso === 'string' && obj.started_at_iso.trim() ? { startedAtIso: obj.started_at_iso.trim() } : {}),
        ...(typeof obj.source === 'string' && obj.source.trim() ? { source: obj.source.trim() } : {}),
        ...(typeof obj.confidence === 'number' ? { confidence: obj.confidence } : {}),
        ...(Array.isArray(obj.tags) ? { tags: obj.tags.map(String) } : {}),
        ...(typeof obj.seq === 'number' ? { seq: obj.seq } : {}),
        ...(obj.isFinal === true || obj.final === true ? { isFinal: true } : {}),
      }
      const streamed = await deps.voiceService.ingestStreamChunk(chunk)
      if (streamed.finalized && deps.onVoiceIngested) {
        await deps.onVoiceIngested({
          owner: chunk.owner ?? owner,
          meetingId,
          title: chunk.title ?? `Meeting ${meetingId}`,
          startedAtIso: chunk.startedAtIso ?? now.toISOString(),
          segments: [],
        }, streamed.finalized)
      }
      const finCal = (streamed.finalized as { calibration?: unknown } | undefined)?.calibration
      reply(res, streamVoiceChunk, { ok: true, ...streamed, ...(finCal ? { calibration: finCal } : {}) })
      return true
    }
    if (path.length === 4 && path[3] === 'ingest') {
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      if (!deps.voiceService) { respond(res, 503, { error: 'VoicePackService is not configured on this host' }); return true }
      const raw = await readJson(req)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ApiError(400, 'Invalid voice transcript payload')
      const obj = raw as Record<string, unknown>
      const minutesOverride = (obj.minutesSummary ?? obj.minutes) && typeof (obj.minutesSummary ?? obj.minutes) === 'object'
        ? (obj.minutesSummary ?? obj.minutes)
        : undefined
      if (obj.fromStream === true && typeof obj.meetingId === 'string' && obj.meetingId.trim()) {
        const meetingId = obj.meetingId.trim()
        const result = await deps.voiceService.finalizeStreamedMeeting(owner, meetingId, {
          ...(typeof obj.title === 'string' ? { title: obj.title } : {}),
          ...(typeof obj.summary === 'string' ? { summary: obj.summary } : {}),
          ...(Array.isArray(obj.tags) ? { tags: obj.tags.map(String) } : {}),
          ...(minutesOverride !== undefined ? { minutesSummary: minutesOverride } : {}),
          nowMs,
        } as Parameters<typeof deps.voiceService.finalizeStreamedMeeting>[2])
        if (deps.onVoiceIngested) {
          await deps.onVoiceIngested({
            owner,
            meetingId,
            title: typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : `Meeting ${meetingId}`,
            startedAtIso: typeof obj.startedAtIso === 'string' && obj.startedAtIso.trim() ? obj.startedAtIso.trim() : now.toISOString(),
            segments: [],
          }, result)
        }
        const cal = (result as { calibration?: unknown }).calibration
        reply(res, ingestVoiceTranscript, { result, ...(cal ? { calibration: cal } : {}) })
        return true
      }
      let transcript: VoiceMeetingTranscript
      if (typeof obj.meetingId === 'string' && typeof obj.title === 'string' && Array.isArray(obj.segments)) {
        transcript = {
          ...(obj as unknown as VoiceMeetingTranscript),
          owner: typeof obj.owner === 'string' && obj.owner.trim() ? obj.owner : owner,
          startedAtIso: typeof obj.startedAtIso === 'string' && obj.startedAtIso.trim() ? obj.startedAtIso : now.toISOString(),
        }
      } else if (typeof obj.transcript === 'string' && obj.transcript.trim()) {
        const rawTs = typeof obj.timestamp === 'string' && obj.timestamp.trim() ? obj.timestamp.trim()
          : typeof obj.startedAtIso === 'string' && obj.startedAtIso.trim() ? obj.startedAtIso.trim() : now.toISOString()
        const speaker = typeof obj.speaker === 'string' && obj.speaker.trim() ? obj.speaker.trim() : owner
        const sourceLabel = typeof obj.source === 'string' && obj.source.trim() ? obj.source.trim() : 'voice_note'
        transcript = {
          owner: typeof obj.owner === 'string' && obj.owner.trim() ? obj.owner : owner,
          meetingId: typeof obj.meetingId === 'string' && obj.meetingId.trim() ? obj.meetingId.trim() : `voice_${nowMs}`,
          title: typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : `Voice Note (${sourceLabel})`,
          startedAtIso: rawTs,
          segments: [{ speaker, text: obj.transcript.trim(), startMs: 0, endMs: 0 }],
        }
      } else {
        throw new ApiError(400, 'Expected meetingId, title, and segments array (or non-empty transcript)')
      }
      const result = await deps.voiceService.ingestTranscript(transcript, {
        nowMs,
        ...(minutesOverride !== undefined ? { minutesSummary: minutesOverride } : {}),
      } as Parameters<typeof deps.voiceService.ingestTranscript>[1])
      if (deps.onVoiceIngested) await deps.onVoiceIngested(transcript, result)
      const cal = (result as { calibration?: unknown }).calibration
      reply(res, ingestVoiceTranscript, { result, ...(cal ? { calibration: cal } : {}) })
      return true
    }
    respond(res, 404, { error: 'Not found' })
    return true
  }

  if (resource === 'mcp') {
    if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required for MCP server management', code: 'owner_token_required' }); return true }
    if (!deps.mcpClientHub) { respond(res, 503, { error: 'McpClientHub is not configured on this host' }); return true }
    if (path.length === 4 && path[3] === 'servers') {
      if (req.method === 'GET') { reply(res, listMcpServers, { servers: deps.mcpClientHub.listServers() }); return true }
      if (req.method === 'POST') {
        const parsed = mcpServerUpsertRequest.safeParse(await readJson(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid MCP server payload')
        const { id, connect, ...entry } = parsed.data
        try {
          const out = await deps.mcpClientHub.upsertServer(id, entry, { ...(connect !== undefined ? { connect } : {}) })
          reply(res, upsertMcpServer, { server: out.server, tools: out.tools.map(t => t.name) })
        } catch (err) {
          if (err instanceof RuntimeSandboxError) { respond(res, 403, { error: err.message, code: err.code }); return true }
          respond(res, 400, { error: err instanceof Error ? err.message : String(err) })
        }
        return true
      }
      respond(res, 405, { error: 'Method not allowed' }); return true
    }
    if (path.length === 5 && path[3] === 'servers' && path[4] && req.method === 'DELETE') {
      if (!(await deps.mcpClientHub.removeServer(path[4]))) { respond(res, 404, { error: `MCP server not found: ${path[4]}` }); return true }
      reply(res, deleteMcpServer, { deleted: true, id: path[4] }); return true
    }
    respond(res, 404, { error: 'Not found' }); return true
  }

  if (resource === 'chief') {
    if (path.length === 4 && path[3] === 'ask') {
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required to run Chief', code: 'owner_token_required' }); return true }
      if (!deps.chief) {
        respond(res, 503, { error: 'Chief model is not configured on this host' })
        return true
      }
      const parsed = askChief.spec.body.safeParse(await readJson(req))
      if (!parsed.success) throw new ApiError(400, 'Invalid Chief ask payload')
      const prov = resolveRequestProvenance(req, auth, parsed.data.provenance)
      const requestId = parsed.data.requestId ?? parsed.data.request_id ?? headerValue(req.headers['idempotency-key'])
      const sessionId = parsed.data.sessionId ?? parsed.data.session_id
      const mainConversation = parsed.data.mainConversation === true
      if (sessionId?.startsWith(mainSessionPrefix)) throw new ApiError(400, 'Chief manages the main conversation')
      if (mainConversation) {
        if (prov.untrusted) throw new ApiError(403, 'Owner required for the main conversation')
        if (!requestId?.trim() || requestId.length > 160 || sessionId || parsed.data.history ||
            typeof parsed.data.stream === 'string' || parsed.data.scopeKey || parsed.data.scope_key ||
            parsed.data.appliesTo || parsed.data.applies_to || parsed.data.project) {
          throw new ApiError(400, 'Main conversation requires a request ID and no client history or scope')
        }
      }
      const acceptHeader = headerValue(req.headers.accept) ?? ''
      const wantsStream = url.searchParams.get('stream') === '1'
        || parsed.data.stream === true
        || acceptHeader.includes('text/event-stream')
      const effectiveSens = prov.untrusted
        ? 'normal'
        : (parsed.data.sensitivity ?? (prov.maxSensitivity === 'l4' ? undefined : prov.maxSensitivity))
      const streamScope = typeof parsed.data.stream === 'string' ? parsed.data.stream : undefined
      const { chiefFocus } = parsed.data
      const selected = chiefFocus?.kind === 'session' && !prov.untrusted ? await selectedChat(deps, owner, chiefFocus.targetId) : undefined
      const originStream = streamScope?.startsWith('ref:') ? streamScope as Ref : selected?.stream
      const counterpartRef = parsed.data.counterpartRef ?? selected?.counterpart
      const askInput = {
        question: parsed.data.question,
        mainConversation,
        history: parsed.data.history,
        sensitivity: effectiveSens,
        ...(requestId ? { requestId } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(chiefFocus ? { chiefFocus } : {}),
        ...(counterpartRef ? { counterpartRef } : {}),
        limits: {
          ...(parsed.data.maxTurns !== undefined ? { maxTurns: parsed.data.maxTurns } : {}),
          ...(parsed.data.timeoutMs !== undefined ? { timeoutMs: parsed.data.timeoutMs } : {}),
          ...(parsed.data.maxTotalTokens !== undefined ? { maxTotalTokens: parsed.data.maxTotalTokens } : {}),
        },
      }
      const scopeKey = parsed.data.scopeKey ?? parsed.data.scope_key
      const resolvedProject = parsed.data.project ?? deps.defaultProject
      const appliesTo = [...new Set([
        ...(parsed.data.appliesTo ?? parsed.data.applies_to ?? []),
        ...(scopeKey ? [scopeKey] : []),
        ...(streamScope ? [streamScope, `contact:${streamScope}`] : []),
        ...(parsed.data.project ? [parsed.data.project, `project:${parsed.data.project}`] : []),
      ])]
      const askCtx = {
        owner,
        store: deps.store,
        clock: deps.clock,
        origin: prov.origin,
        ...(prov.untrusted ? { maxSensitivity: 'normal' as const } : {}),
        ...(originStream ? { originStream } : {}),
        ...(counterpartRef ? { counterpartRef } : {}),
        ledger: deps.ledger,
        caps: deps.caps,
        outboundGate: deps.outboundGate,
        dualBrain: deps.memoryRouter?.dualBrain ?? deps.dualBrain,
        memoryRouter: deps.memoryRouter,
        dreamEngine: deps.dreamEngine,
        ...(deps.evolutionService ? { evolutionService: deps.evolutionService } : {}),
        harness: deps.harness,
        harnessTools: deps.harnessTools,
        agentSpecSync: deps.specSync,
        skillLoader: deps.skillLoader,
        mcpClientHub: deps.mcpClientHub,
        policyGate: deps.policyGate,
        hookBus: deps.hookBus,
        ...(deps.egressBroker !== undefined ? { egressBroker: deps.egressBroker } : {}),
        ...(deps.workspaceRoot !== undefined ? { workspaceRoot: deps.workspaceRoot } : {}),
        ...(deps.triageModel !== undefined ? { triageModel: deps.triageModel } : {}),
        defaultProject: resolvedProject,
        ...(appliesTo.length > 0 ? { appliesTo } : {}),
        grantVersion: deps.grantVersion,
        streamSensitivity: deps.streamSensitivity,
      }
      if (wantsStream && typeof deps.chief.askStream === 'function') {
        let closed = false
        const abortController = new AbortController()
        const cancelDisconnect = () => {
          closed = true
          abortController.abort()
        }
        req.on('aborted', cancelDisconnect)
        res.on('close', () => {
          if (!res.writableFinished) cancelDisconnect()
        })
        const send = openEventStream(res, askChief)
        res.write(': connected\n\n')
        try {
          for await (const chunk of deps.chief.askStream({ ...askInput, abortSignal: abortController.signal }, askCtx)) {
            if (closed || res.writableEnded) break
            if (chunk.type === 'done' && chunk.result) {
              const enriched = enrichChiefAskResult(chunk.result, deps)
              const payload = {
                ...chunk,
                result: enriched,
                ...(enriched.verificationBadge ? { verificationBadge: enriched.verificationBadge } : {}),
              }
              send({ type: chunk.type, data: payload })
            } else {
              send({ type: chunk.type, data: chunk } as ChiefStreamFrame)
            }
          }
        } catch (err) {
          if (!res.writableEnded) {
            const message = err instanceof Error ? err.message : String(err)
            send({ type: 'error', data: { type: 'error', error: message } })
          }
        } finally {
          if (!res.writableEnded) res.end()
        }
        return true
      }
      const answer = await deps.chief.ask(askInput, askCtx).catch(err => {
        if (err instanceof ChiefSpecError) throw new ApiError(err.status, err.message)
        throw err
      })
      reply(res, askChief, enrichChiefAskResult(answer, deps))
      return true
    }
    respond(res, 404, { error: 'Not found' })
    return true
  }

  if (resource === 'routines') {
    await handleRoutines(ctx)
    return true
  }

  if (resource === 'policy') {
    if (path.length === 4 && path[3] === 'elevations') {
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
      if (!deps.policyGate) { respond(res, 503, { error: 'UnifiedPolicyGate is not configured on this host' }); return true }
      const parsed = policyElevationGrantRequest.safeParse(await readJsonOptional(req) ?? {})
      if (!parsed.success) throw new ApiError(400, 'Invalid policy elevation payload')
      const grant = deps.policyGate.grantAgentSpecElevation({
        owner, capability: parsed.data.capability, specId: parsed.data.specId ?? parsed.data.spec_id,
        reason: parsed.data.reason, nowMs,
      })
      reply(res, grantPolicyElevation, { grant })
      return true
    }
    return false
  }

  if (resource === 'models') {
    if (path[3] === 'connections') return handleConnections(ctx)
    if (path[3] === 'reading') return handleReading(ctx)
    if (path.length === 4 && path[3] === 'usage') {
      if (req.method !== 'GET') throw new ApiError(405, 'Method not allowed')
      if (!auth.isOwnerToken) throw new ApiError(403, 'Owner token required')
      const query = usageQuery.safeParse(Object.fromEntries(url.searchParams))
      if (!query.success) throw new ApiError(400, 'Invalid usage query')
      const ledger = deps.store.context.services.usage ?? new UsageLedger({ owner, db: deps.store.rawDb, now: () => nowMs })
      if (ledger.owner !== owner) throw new ApiError(403, 'Unexpected owner')
      reply(res, listModelUsage, ledger.report(query.data))
      return true
    }
    const routers = resolveApiModelRouters(deps)
    const primary = deps.modelRouters?.chief ?? deps.modelRouter ?? routers[0]!
    if (path.length === 4 && path[3] === 'providers') {
      if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
      const roles = Object.fromEntries(LOGICAL_MODEL_ROLES.map((r) => {
        const rRouter = deps.modelRouters?.[r] ?? primary
        const head = rRouter.resolveForRole(r)[0]
        return [r, { model: head?.model ?? rRouter.model, firstParty: head?.firstParty ?? rRouter.firstParty }]
      }))
      reply(res, listModelProviders, { providers: primary.getProviderStatuses(auth.isOwnerToken), roles })
      return true
    }
    if (path.length === 5 && path[3] === 'providers' && path[4] === 'reload') {
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required to reload model providers', code: 'owner_token_required' }); return true }
      for (const r of routers) if (r !== primary) r.reloadProviders()
      reply(res, reloadModelProviders, { ok: true, reloadedAt: nowMs, ...primary.reloadProviders() })
      return true
    }
    return false
  }

  return false
}
