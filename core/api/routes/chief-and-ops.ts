import { join } from 'node:path'
import { z } from 'zod'
import { hasIndependentVerificationReceipt } from '../../chief/intent-router.ts'
import { WorktreeManager } from '../../workspace/worktree-manager.ts'
import type { VoiceMeetingTranscript, VoiceStreamChunkInput } from '../../pack-ports.ts'
import {
  harnessSteerRequest, mcpServerUpsertRequest, openLoopActionRequest, pluginActionRequest,
  policyElevationGrantRequest, policySimulateRequest, routineCreateRequest, routinePatchRequest,
  workspaceActiveUpdateRequest,
} from '../schemas.ts'
import { LOGICAL_MODEL_ROLES, ModelRouter } from '../../model/router.ts'
import { simulatePolicy } from '../../policy/simulator.ts'
import { AmbientJudge } from '../../proactivity/ambient-judge.ts'
import { UnifiedLoopLedger, type OpenLoopState } from '../../proactivity/unified-loops.ts'
import { UNIFIED_LOOP_STATES, type UnifiedLoopState } from '../../proactivity/unified-loops.ts'
import type { RoutineMatchConfig, RoutineRecord } from '../../proactivity/routines.ts'
import { RuntimeSandboxError } from '../../runtime/sandbox-error.ts'
import { resolveStateDir } from '../../storage/paths.ts'
import { WorkspaceContextManager } from '../../workspace/context-manager.ts'
import {
  ApiError, headerValue, provenanceSchema, readJson, readJsonOptional,
  resolveRequestProvenance, respond, type ApiRouteContext, type SuperAgentApiDeps,
} from '../context.ts'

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
        budgetPool: deps.store.context.routerBudgets,
        modelPresets: () => deps.store.context.packRegistry.modelRoutingPresets(),
      })
    deps.store.context.services.modelRouter = router
    collected.add(router)
  }
  return [...collected]
}

function resolveWorkspaceManager(deps: SuperAgentApiDeps): WorkspaceContextManager {
  if (deps.workspaceContextManager) return deps.workspaceContextManager
  let mgr = deps.store.context.services.workspaceManager
  if (!mgr) {
    mgr = new WorkspaceContextManager({
      initialWorkspaceRoot: deps.workspaceRoot ?? null,
      stateFilePath: deps.paths ? join(deps.paths.stateFilesDir, 'active-workspace.json') : undefined,
      specSync: deps.specSync, skillLoader: deps.skillLoader,
      worktreeManager: new WorktreeManager({ activeWorkspaceRoot: deps.workspaceRoot ?? null }),
    })
    deps.store.context.services.workspaceManager = mgr
  } else {
    mgr.bindRuntime({ specSync: deps.specSync, skillLoader: deps.skillLoader })
  }
  return mgr
}

const groupListeningPolicySchema = z.enum(['inherit', 'every_message', 'mentions_only'])
const botPolicySchema = z.enum(['ignore', 'group_updates', 'always_act', 'treat_like_person'])

const chiefAskSchema = z.object({
  question: z.string().trim().min(1).max(4000),
  sensitivity: z.enum(['normal', 'l4', 'unknown']).optional(),
  requestId: z.string().trim().min(1).max(160).optional(),
  request_id: z.string().trim().min(1).max(160).optional(),
  sessionId: z.string().trim().min(1).max(160).optional(),
  session_id: z.string().trim().min(1).max(160).optional(),
  scopeKey: z.string().trim().min(1).max(256).optional(),
  scope_key: z.string().trim().min(1).max(256).optional(),
  stream: z.union([z.boolean(), z.string().trim().min(1).max(256)]).optional(),
  project: z.string().trim().min(1).max(160).optional(),
  appliesTo: z.array(z.string().trim().min(1).max(256)).max(32).optional(),
  applies_to: z.array(z.string().trim().min(1).max(256)).max(32).optional(),
  maxTurns: z.number().int().min(1).max(16).optional(),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
  maxTotalTokens: z.number().int().min(1_000).max(200_000).optional(),
  provenance: provenanceSchema.optional(),
  history: z.array(z.object({
    role: z.enum(['user', 'assistant']),
    content: z.string().max(4000),
  }).strict()).max(20).optional(),
}).strict()

const SLOW_TAIL_LABEL_RE = /\[慢源超时已收敛:\s*([^\]]+)\]/u

function extractChiefSlowSourceLabel(answer: {
  answer?: string
  slowSourceLabel?: string
  toolCalls?: ReadonlyArray<{ summary?: string }>
}, deps: SuperAgentApiDeps, runId?: string): string | undefined {
  if (typeof answer.slowSourceLabel === 'string' && answer.slowSourceLabel.trim()) {
    return answer.slowSourceLabel.trim()
  }
  const ansMatch = typeof answer.answer === 'string' ? SLOW_TAIL_LABEL_RE.exec(answer.answer) : null
  if (ansMatch) return `慢源超时已收敛: ${ansMatch[1]!.trim()}`
  for (const tc of answer.toolCalls ?? []) {
    const m = typeof tc.summary === 'string' ? SLOW_TAIL_LABEL_RE.exec(tc.summary) : null
    if (m) return `慢源超时已收敛: ${m[1]!.trim()}`
  }
  if (runId) {
    const hStore = deps.harness?.store ?? deps.store.harness
    for (const t of hStore.listTasks(runId)) {
      const m = typeof t.resultSummary === 'string' ? SLOW_TAIL_LABEL_RE.exec(t.resultSummary) : null
      if (m) return `慢源超时已收敛: ${m[1]!.trim()}`
    }
    for (const ev of hStore.listEvents(runId, { limit: 100 })) {
      const p = ev.payload && typeof ev.payload === 'object' ? (ev.payload as Record<string, unknown>) : null
      if (typeof p?.slowSourceLabel === 'string' && p.slowSourceLabel.trim()) return p.slowSourceLabel.trim()
    }
  }
  return undefined
}

function enrichChiefAskResult<T extends Record<string, unknown>>(answer: T, deps: SuperAgentApiDeps): T & {
  verificationBadge?: 'verifier_independent' | 'slow_tail_converged'
  slowSourceLabel?: string
} {
  const existingBadge: 'verifier_independent' | 'slow_tail_converged' | undefined =
    answer.verificationBadge === 'verifier_independent' || answer.verificationBadge === 'slow_tail_converged'
      ? answer.verificationBadge
      : undefined
  const runId = typeof answer.runId === 'string' ? answer.runId : undefined
  const slowSourceLabel = extractChiefSlowSourceLabel(
    answer as { answer?: string; slowSourceLabel?: string; toolCalls?: ReadonlyArray<{ summary?: string }> },
    deps,
    runId,
  )
  const validation = answer.validation as { outcome?: string; violations?: ReadonlyArray<{ code?: string }> } | undefined
  const missingVerif = validation?.outcome === 'degraded'
    && Boolean(validation.violations?.some(v => v.code === 'missing_independent_verification'))
  let verificationBadge: 'verifier_independent' | 'slow_tail_converged' | undefined = existingBadge
  if (!verificationBadge && runId && !missingVerif) {
    const hStore = deps.harness?.store ?? deps.store.harness
    if (hasIndependentVerificationReceipt(hStore, runId)) verificationBadge = 'verifier_independent'
  }
  if (!verificationBadge && slowSourceLabel) verificationBadge = 'slow_tail_converged'
  return {
    ...answer,
    ...(verificationBadge ? { verificationBadge } : {}),
    ...(slowSourceLabel ? { slowSourceLabel } : {}),
  }
}

export async function handleChiefAndOpsRoutes(resource: string, ctx: ApiRouteContext): Promise<boolean> {
  const { req, res, path, url, deps, auth, owner, now, nowMs } = ctx

  if (resource === 'plugins') {
    if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
    const registry = deps.packRegistry
    const dynamicLoaded = () => registry?.listDynamicPacks() ?? []
    const builtinPackItems = () => (registry?.toPluginManifests() ?? []).map(m => ({
      id: m.id, name: m.name, version: m.version, kind: m.kind,
      enabled: true, loaded: true, trust: 'trusted' as const, permissions: [...m.permissions], sourceDir: '',
      origin: 'builtin' as const,
    }))
    const allListed = () => {
      const dyn = dynamicLoaded()
      if (dyn.length > 0) return dyn
      return builtinPackItems()
    }
    if (path.length === 3 && req.method === 'GET') {
      respond(res, 200, {
        items: allListed(),
        builtinPacks: builtinPackItems(),
        dynamicPlugins: dynamicLoaded(),
      })
      return true
    }
    const loader = registry?.getDynamicLoader()
    if (!registry || !loader) { respond(res, 503, { error: 'Dynamic pack loader is not configured on this host' }); return true }
    if (path.length === 3 && req.method === 'POST') {
      const raw = await readJsonOptional(req)
      const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
      const action = typeof obj.action === 'string' ? obj.action.trim() : undefined
      const parsed = pluginActionRequest.safeParse({
        ...(obj.id !== undefined ? { id: obj.id } : {}),
        ...(obj.enabled !== undefined ? { enabled: obj.enabled } : {}),
      })
      if (!parsed.success) throw new ApiError(400, 'Invalid plugin action payload')
      if ((action === 'reload' && !parsed.data.id) || !parsed.data.id) {
        const reloaded = await registry.loadDynamicPacks()
        respond(res, 200, { ok: true, reloaded, items: registry.listDynamicPacks() }); return true
      }
      const id = parsed.data.id
      let plugin = null
      if (action === 'disable' || parsed.data.enabled === false) {
        plugin = await registry.disableDynamicPack(id)
      } else if (action === 'enable' || parsed.data.enabled === true) {
        plugin = await registry.enableDynamicPack(id)
      } else if (action === 'reload') {
        const current = registry.listDynamicPacks().find(p => p.id === id)
        if (current?.sourceDir) {
          await registry.loadDynamicPack(current.sourceDir)
          plugin = registry.listDynamicPacks().find(p => p.id === id) ?? null
        }
      } else {
        throw new ApiError(400, 'Expected action (enable|disable|reload) or enabled boolean')
      }
      if (!plugin) { respond(res, 404, { error: `Plugin not found: ${id}` }); return true }
      respond(res, 200, { ok: true, plugin, items: registry.listDynamicPacks() }); return true
    }
    if (path.length === 5 && path[3] && path[4] && req.method === 'POST') {
      const [pluginId, action] = [path[3], path[4]]
      if (action === 'enable' || action === 'disable') {
        const plugin = action === 'enable' ? await registry.enableDynamicPack(pluginId) : await registry.disableDynamicPack(pluginId)
        if (!plugin) { respond(res, 404, { error: `Plugin not found: ${pluginId}` }); return true }
        respond(res, 200, { ok: true, plugin, items: registry.listDynamicPacks() }); return true
      }
      if (action === 'reload') {
        const current = registry.listDynamicPacks().find(p => p.id === pluginId)
        if (!current?.sourceDir) { respond(res, 404, { error: `Plugin not found: ${pluginId}` }); return true }
        await registry.loadDynamicPack(current.sourceDir)
        respond(res, 200, { ok: true, plugin: registry.listDynamicPacks().find(p => p.id === pluginId) ?? null, items: registry.listDynamicPacks() }); return true
      }
    }
    respond(res, 404, { error: 'Not found' }); return true
  }

  if (resource === 'ambient') {
    if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
    if (path.length !== 4 || path[3] !== 'policies') { respond(res, 404, { error: 'Not found' }); return true }
    const judge = deps.ambientJudge ?? new AmbientJudge(deps.store.rawDb, { nowMs: () => nowMs })
    if (req.method === 'GET') {
      const stream = url.searchParams.get('stream')?.trim() || undefined
      const items = deps.store.ops.listAmbientPolicies(owner, stream)
      respond(res, 200, { ...(stream ? { stream, policy: judge.getStreamPolicy(owner, stream) } : {}), items })
      return true
    }
    if (req.method === 'PATCH' || req.method === 'PUT' || req.method === 'POST') {
      const raw = await readJson(req)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ApiError(400, 'Invalid ambient policy payload')
      const obj = raw as Record<string, unknown>
      const stream = typeof obj.stream === 'string' ? obj.stream.trim() : ''
      if (!stream) throw new ApiError(400, 'Missing stream')
      const groupRaw = obj.groupPolicy ?? obj.group_policy
      const botRaw = obj.botPolicy ?? obj.bot_policy
      const parsedGroup = groupRaw !== undefined ? groupListeningPolicySchema.safeParse(groupRaw) : null
      if (parsedGroup && !parsedGroup.success) throw new ApiError(400, 'Invalid groupPolicy')
      const parsedBot = botRaw !== undefined ? botPolicySchema.safeParse(botRaw) : null
      if (parsedBot && !parsedBot.success) throw new ApiError(400, 'Invalid botPolicy')
      const saved = judge.setGroupPolicy(owner, stream, {
        ...(parsedGroup?.success ? { groupPolicy: parsedGroup.data } : {}),
        ...(parsedBot?.success ? { botPolicy: parsedBot.data } : {}),
        nowMs,
      })
      respond(res, 200, { stream, policy: judge.getStreamPolicy(owner, stream), saved })
      return true
    }
    respond(res, 405, { error: 'Method not allowed' }); return true
  }

  if (resource === 'open-loops') {
    if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
    const loopsEngine = deps.openLoops ?? deps.store.openLoops
    if (path.length === 3 && req.method === 'GET') {
      const stream = url.searchParams.get('stream')?.trim() || undefined
      const rawStates = url.searchParams.get('state')?.split(',').map(s => s.trim()).filter(Boolean)
      const unifiedStates = rawStates?.filter((s): s is UnifiedLoopState => (UNIFIED_LOOP_STATES as readonly string[]).includes(s))
      const legacyStates = rawStates?.filter((s): s is OpenLoopState => ['pending_me', 'waiting_other', 'snoozed', 'done', 'ignored'].includes(s))
      const items = loopsEngine.listLoops(owner, { ...(stream ? { stream } : {}), ...(legacyStates && legacyStates.length > 0 ? { states: legacyStates } : {}) })
      const unifiedItems = loopsEngine.listUnifiedLoops(owner, { ...(stream ? { stream } : {}), ...(unifiedStates && unifiedStates.length > 0 ? { states: unifiedStates } : {}) })
      const cards = loopsEngine.listActiveCards(owner, stream ? { stream } : {})
      respond(res, 200, { items, unifiedItems, cards })
      return true
    }
    if (path.length === 5 && path[3] && path[4] && req.method === 'POST') {
      const loopId = path[3]
      const loop = loopsEngine.getLoop(loopId)
      if (!loop || loop.owner !== owner) { respond(res, 404, { error: `Open loop not found: ${loopId}` }); return true }
      const subAction = path[4]
      const body = await readJsonOptional(req)
      const bodyObj = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {}
      let action: 'done' | 'snooze' | 'ignore' | 'reopen'
      if (subAction === 'action') {
        const rawAction = bodyObj.action === 'resolve' ? 'done' : bodyObj.action
        const parsed = openLoopActionRequest.safeParse({ ...bodyObj, action: rawAction })
        if (!parsed.success) throw new ApiError(400, 'Invalid open-loop action payload')
        action = parsed.data.action
      } else if (subAction === 'resolve' || subAction === 'done') {
        action = 'done'
      } else if (subAction === 'snooze' || subAction === 'ignore' || subAction === 'reopen') {
        action = subAction
      } else {
        respond(res, 404, { error: 'Not found' }); return true
      }
      const nextState: OpenLoopState = action === 'done' ? 'done' : action === 'snooze' ? 'snoozed' : action === 'ignore' ? 'ignored' : (loop.direction === 'i_owe' ? 'pending_me' : 'waiting_other')
      const snoozeUntil = typeof bodyObj.until === 'string' ? Date.parse(bodyObj.until) || undefined : undefined
      const resolution = typeof bodyObj.reason === 'string' ? bodyObj.reason : undefined
      const tr = loopsEngine.transitionState(owner, loopId, nextState, { snoozeUntil, resolution, nowMs })
      respond(res, 200, { loop: tr.loop ?? loopsEngine.getLoop(loopId) })
      return true
    }
    respond(res, 404, { error: 'Not found' })
    return true
  }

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
      respond(res, 200, { ok: true, ...streamed, ...(finCal ? { calibration: finCal } : {}) })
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
        respond(res, 200, { result, ...(cal ? { calibration: cal } : {}) })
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
      respond(res, 200, { result, ...(cal ? { calibration: cal } : {}) })
      return true
    }
    respond(res, 404, { error: 'Not found' })
    return true
  }

  if (resource === 'mcp') {
    if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required for MCP server management', code: 'owner_token_required' }); return true }
    if (!deps.mcpClientHub) { respond(res, 503, { error: 'McpClientHub is not configured on this host' }); return true }
    if (path.length === 4 && path[3] === 'servers') {
      if (req.method === 'GET') { respond(res, 200, { servers: deps.mcpClientHub.listServers() }); return true }
      if (req.method === 'POST') {
        const parsed = mcpServerUpsertRequest.safeParse(await readJson(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid MCP server payload')
        const { id, connect, ...entry } = parsed.data
        try {
          const out = await deps.mcpClientHub.upsertServer(id, entry, { ...(connect !== undefined ? { connect } : {}) })
          respond(res, 200, { server: out.server, tools: out.tools.map(t => t.name) })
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
      respond(res, 200, { deleted: true, id: path[4] }); return true
    }
    respond(res, 404, { error: 'Not found' }); return true
  }

  if (resource === 'chief') {
    if (path.length === 4 && path[3] === 'ask') {
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      if (!deps.chief) {
        respond(res, 503, { error: 'Chief model is not configured on this host' })
        return true
      }
      const parsed = chiefAskSchema.safeParse(await readJson(req))
      if (!parsed.success) throw new ApiError(400, 'Invalid Chief ask payload')
      const prov = resolveRequestProvenance(req, auth, parsed.data.provenance)
      const requestId = parsed.data.requestId ?? parsed.data.request_id ?? headerValue(req.headers['idempotency-key'])
      const sessionId = parsed.data.sessionId ?? parsed.data.session_id
      const acceptHeader = headerValue(req.headers.accept) ?? ''
      const wantsStream = url.searchParams.get('stream') === '1'
        || parsed.data.stream === true
        || acceptHeader.includes('text/event-stream')
      const effectiveSens = prov.untrusted
        ? 'normal'
        : (parsed.data.sensitivity ?? (prov.maxSensitivity === 'l4' ? undefined : prov.maxSensitivity))
      const askInput = {
        question: parsed.data.question,
        history: parsed.data.history,
        sensitivity: effectiveSens,
        ...(requestId ? { requestId } : {}),
        ...(sessionId ? { sessionId } : {}),
        limits: {
          ...(parsed.data.maxTurns !== undefined ? { maxTurns: parsed.data.maxTurns } : {}),
          ...(parsed.data.timeoutMs !== undefined ? { timeoutMs: parsed.data.timeoutMs } : {}),
          ...(parsed.data.maxTotalTokens !== undefined ? { maxTotalTokens: parsed.data.maxTotalTokens } : {}),
        },
      }
      const scopeKey = parsed.data.scopeKey ?? parsed.data.scope_key
      const streamScope = typeof parsed.data.stream === 'string' ? parsed.data.stream : undefined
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
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        })
        res.write(': connected\n\n')
        try {
          for await (const chunk of deps.chief.askStream({ ...askInput, abortSignal: abortController.signal }, askCtx)) {
            if (closed || res.writableEnded) break
            if (chunk.type === 'done' && chunk.result) {
              const enriched = enrichChiefAskResult(chunk.result as unknown as Record<string, unknown>, deps)
              const payload = {
                ...chunk,
                result: enriched,
                ...(enriched.verificationBadge ? { verificationBadge: enriched.verificationBadge } : {}),
                ...(enriched.slowSourceLabel ? { slowSourceLabel: enriched.slowSourceLabel } : {}),
              }
              res.write(`event: ${chunk.type}\ndata: ${JSON.stringify(payload)}\n\n`)
            } else {
              res.write(`event: ${chunk.type}\ndata: ${JSON.stringify(chunk)}\n\n`)
            }
          }
        } catch (err) {
          if (!res.writableEnded) {
            const message = err instanceof Error ? err.message : String(err)
            res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: message })}\n\n`)
          }
        } finally {
          if (!res.writableEnded) res.end()
        }
        return true
      }
      const answer = await deps.chief.ask(askInput, askCtx)
      respond(res, 200, enrichChiefAskResult(answer as unknown as Record<string, unknown>, deps))
      return true
    }
    if (path.length === 6 && path[3] === 'sessions' && path[4] && (path[5] === 'steer' || path[5] === 'interrupt' || path[5] === 'abort')) {
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      if (!auth.isOwnerToken) {
        respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
        return true
      }
      if (!deps.chief) {
        respond(res, 503, { error: 'Chief model is not configured on this host' })
        return true
      }
      const sessionId = path[4]
      const action = path[5]
      if (action === 'steer') {
        const parsed = harnessSteerRequest.safeParse(await readJson(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid steer payload')
        try {
          await deps.chief.steerSession(sessionId, parsed.data.message, parsed.data.action)
        } catch (err) {
          if (deps.harness) {
            await deps.harness.steerSession(sessionId, parsed.data.message, parsed.data.action)
          } else {
            throw err
          }
        }
        respond(res, 200, { ok: true, session_id: sessionId, action: parsed.data.action ?? 'steer' })
        return true
      }
      const body = await readJsonOptional(req)
      const reason = body && typeof body === 'object' && typeof (body as { reason?: unknown }).reason === 'string'
        ? String((body as { reason: string }).reason).trim()
        : (action === 'abort' ? 'Aborted by owner' : 'Interrupted by owner')
      if (action === 'interrupt') {
        await deps.chief.interruptSession(sessionId, reason)
        await deps.harness?.interruptSession(sessionId, reason).catch(() => {})
        respond(res, 200, { ok: true, session_id: sessionId, action: 'interrupt' })
        return true
      }
      await deps.chief.abortSession(sessionId, reason)
      await deps.harness?.interruptSession(sessionId, reason).catch(() => {})
      respond(res, 200, { ok: true, session_id: sessionId, action: 'abort' })
      return true
    }
    respond(res, 404, { error: 'Not found' })
    return true
  }

  if (resource === 'routines') {
    if (!deps.routineScheduler) { respond(res, 503, { error: 'RoutineScheduler is not configured on this host' }); return true }
    if (path.length === 3) {
      if (req.method === 'GET') { respond(res, 200, { items: deps.routineScheduler.listRoutines(owner) }); return true }
      if (req.method === 'POST') {
        if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
        const parsed = routineCreateRequest.safeParse(await readJson(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid routine payload')
        const d = parsed.data
        const match: RoutineMatchConfig | undefined = d.match
          ? (d.match as RoutineMatchConfig)
          : (d.timezone || d.prompt || d.scope_key || d.scopeKey || d.target || d.action)
            ? {
                ...(d.timezone ? { timeZone: d.timezone } : {}),
                ...(d.prompt ? { prompt: d.prompt } : {}),
                ...(d.action ? { action: d.action } : {}),
                ...(d.scope_key ?? d.scopeKey ? { stream: d.scope_key ?? d.scopeKey } : {}),
                ...(d.target ? { target: d.target } : {}),
              }
            : undefined
        const agentSpecId = d.agent_spec_id ?? d.agentSpecId ?? null
        if (agentSpecId !== null) {
          const harnessSpec = deps.harness ? deps.harness.store.getAgentSpec(agentSpecId) : null
          const rawSpec = !deps.harness ? deps.store.ops.getAgentSpecOwnership(agentSpecId) : null
          const specOwner = harnessSpec ? harnessSpec.owner : rawSpec?.owner
          const isDeleted = harnessSpec ? harnessSpec.deletedAt != null : rawSpec?.deletedAt != null
          if (!specOwner || specOwner !== owner || isDeleted) throw new ApiError(404, `Agent spec not found: ${agentSpecId}`)
        }
        const routine = deps.routineScheduler.createRoutine({
          routineId: d.routine_id ?? d.routineId, owner, agentSpecId, kind: d.kind, title: d.title,
          scheduleExpr: d.schedule_expr ?? d.scheduleExpr ?? d.cron ?? null, match: match ?? null,
          state: d.state ?? (d.enabled === false ? 'paused' : 'active'), nowMs,
        })
        respond(res, 200, { routine }); return true
      }
      respond(res, 405, { error: 'Method not allowed' }); return true
    }
    const scheduler = deps.routineScheduler
    const triggerRoutineNow = async (existing: RoutineRecord, routineId: string) => {
      if (deps.onTriggerRoutine) {
        try {
          const result = await deps.onTriggerRoutine(existing, { nowMs })
          const updated = scheduler.recordSuccess(routineId, nowMs)
          respond(res, 200, { routine: updated, triggered_at: nowMs, ...(result !== undefined ? { result } : {}) })
        } catch (err) {
          const updated = scheduler.recordFailure(routineId, nowMs)
          respond(res, 500, { error: err instanceof Error ? err.message : String(err), routine: updated })
        }
        return true
      }
      respond(res, 503, { routine: existing, error: 'Routine executor unavailable' }); return true
    }
    if (path.length === 5 && path[3] && path[4] === 'run') {
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
      const existing = deps.routineScheduler.getRoutine(path[3])
      if (!existing || existing.owner !== owner) { respond(res, 404, { error: 'Routine not found' }); return true }
      return triggerRoutineNow(existing, path[3])
    }
    if (path.length === 4 && path[3]) {
      const routineId = path[3]
      const existing = deps.routineScheduler.getRoutine(routineId)
      if (!existing || existing.owner !== owner) { respond(res, 404, { error: 'Routine not found' }); return true }
      if (req.method === 'GET') { respond(res, 200, { routine: existing }); return true }
      if (req.method === 'PATCH') {
        if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
        const parsed = routinePatchRequest.safeParse(await readJson(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid routine patch payload')
        const d = parsed.data
        if (d.action === 'run_now') return triggerRoutineNow(existing, routineId)
        const nextState = d.action === 'pause' ? 'paused' : d.action === 'resume' ? 'active' : d.action === 'park' ? 'parked'
          : d.state ?? (d.enabled === undefined ? undefined : (d.enabled ? 'active' : 'paused'))
        const mergedMatch: RoutineMatchConfig | null | undefined = d.match !== undefined
          ? (d.match as RoutineMatchConfig | null)
          : (d.timezone !== undefined || d.prompt !== undefined)
            ? { ...(existing.match ?? {}), ...(d.timezone !== undefined ? { timeZone: d.timezone } : {}), ...(d.prompt !== undefined ? { prompt: d.prompt } : {}) }
            : undefined
        const updated = deps.routineScheduler.updateRoutine(routineId, {
          ...(d.title !== undefined ? { title: d.title } : {}),
          ...((d.agent_spec_id ?? d.agentSpecId) !== undefined ? { agentSpecId: d.agent_spec_id ?? d.agentSpecId } : {}),
          ...((d.schedule_expr ?? d.scheduleExpr ?? d.cron) !== undefined ? { scheduleExpr: d.schedule_expr ?? d.scheduleExpr ?? d.cron } : {}),
          ...(mergedMatch !== undefined ? { match: mergedMatch } : {}),
          ...(nextState !== undefined ? { state: nextState } : {}),
          nowMs,
        })
        respond(res, 200, { routine: updated }); return true
      }
      if (req.method === 'DELETE') {
        if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
        if (!deps.routineScheduler.deleteRoutine(owner, routineId)) { respond(res, 404, { error: 'Routine not found' }); return true }
        respond(res, 200, { deleted: true, routine_id: routineId }); return true
      }
      respond(res, 405, { error: 'Method not allowed' }); return true
    }
    respond(res, 404, { error: 'Not found' }); return true
  }

  if (resource === 'policy') {
    if (path.length === 4 && path[3] === 'simulate') {
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' }); return true }
      if (!deps.policyGate) { respond(res, 503, { error: 'UnifiedPolicyGate is not configured on this host' }); return true }
      const parsed = policySimulateRequest.safeParse(await readJson(req))
      if (!parsed.success) throw new ApiError(400, 'Invalid policy simulate payload')
      const sim = simulatePolicy({
        policyGate: deps.policyGate,
        db: deps.store.rawDb,
        toolPlane: deps.toolRegistry,
        harnessStore: deps.harness?.store,
        defaultOwner: owner,
        nowMs: () => nowMs,
      }, parsed.data)
      respond(res, 200, sim)
      return true
    }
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
      respond(res, 201, { grant })
      return true
    }
    return false
  }

  if (resource === 'models') {
    const routers = resolveApiModelRouters(deps)
    const primary = deps.modelRouters?.chief ?? deps.modelRouter ?? routers[0]!
    if (path.length === 4 && path[3] === 'providers') {
      if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
      const roles = Object.fromEntries(LOGICAL_MODEL_ROLES.map((r) => {
        const rRouter = deps.modelRouters?.[r] ?? primary
        const head = rRouter.resolveForRole(r)[0]
        return [r, { model: head?.model ?? rRouter.model, firstParty: head?.firstParty ?? rRouter.firstParty }]
      }))
      respond(res, 200, { providers: primary.getProviderStatuses(), roles })
      return true
    }
    if (path.length === 5 && path[3] === 'providers' && path[4] === 'reload') {
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required to reload model providers', code: 'owner_token_required' }); return true }
      for (const r of routers) if (r !== primary) r.reloadProviders()
      respond(res, 200, { ok: true, reloadedAt: nowMs, ...primary.reloadProviders() })
      return true
    }
    return false
  }

  if (resource === 'workspace') {
    const manager = resolveWorkspaceManager(deps)
    if (path.length === 4 && path[3] === 'active') {
      if (req.method === 'GET') { respond(res, 200, manager.getActiveWorkspace()); return true }
      if (req.method === 'PUT') {
        if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required to update active workspace', code: 'owner_token_required' }); return true }
        const parsed = workspaceActiveUpdateRequest.safeParse(await readJson(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid workspace payload')
        const rawRoot = parsed.data.workspaceRoot !== undefined ? parsed.data.workspaceRoot : parsed.data.workspace_root !== undefined ? parsed.data.workspace_root : parsed.data.path
        if (rawRoot === undefined) throw new ApiError(400, 'workspaceRoot is required')
        try {
          respond(res, 200, await manager.setActiveWorkspace(rawRoot, { reason: parsed.data.reason }))
        } catch (err) {
          throw new ApiError(400, err instanceof Error ? err.message : 'Invalid workspace directory')
        }
        return true
      }
      respond(res, 405, { error: 'Method not allowed' })
      return true
    }
    return false
  }

  return false
}
