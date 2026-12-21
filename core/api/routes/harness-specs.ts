import { CheckpointConflict } from '../../harness/checkpoint-tree.ts'
import { CheckpointBusy } from '../../harness/store/workspace-checkpoints.ts'
import { checkedAgentSpecElevation } from '../../harness/facade/lifecycle.ts'
import { isChiefSpec } from '../../harness/chief-spec.ts'
import { chiefProviderModel } from '../../chief/dispatch.ts'
import {
  harnessDiffNoteCreateRequest,
  harnessDiffNoteSendRequest,
  harnessKillSessionRequest,
  harnessPatchSpecRequest,
  harnessSteerRequest,
  harnessSwitchModelRequest,
  harnessUpsertSpecRequest,
} from '../schemas.ts'
import { reply } from '../contract.ts'
import {
  createHarnessDiffNote, createHarnessSpec, deleteHarnessSpec, dryRunHarnessSpec, exportHarnessSpec, getHarnessSessionDiff,
  getHarnessSessionTranscript, getHarnessSpec, importHarnessSpec, killHarnessSession, listHarnessDiffNotes, listHarnessSpecRevisions,
  listHarnessSpecs, resumeHarnessSession, rollbackHarnessCheckpoint, rollbackHarnessSpec, sendHarnessDiffNotes, steerHarnessSession, switchHarnessSessionModel,
  updateHarnessSpec,
} from './harness-specs.contract.ts'
import { normalizeEgressInput, type AgentEffort, type AgentSpecEgress } from '../../harness/agent-spec.ts'
import {
  extractCanonicalRuntimeId,
  isExternalCliRuntime,
  isFirstPartyModelPrefix,
  resolveProviderSensitivityCeiling,
  type AgentSpec,
  type WorkspaceMode,
} from '../../harness/schema.ts'
import { parseSpecMarkdown, serializeSpecMarkdown } from '../../harness/spec-sync.ts'
import {
  projectSpecTriggerRoutines,
  syncSpecTriggersWithScheduler,
} from '../../harness/spec-sync/triggers.ts'
import {
  evaluateCronMatch,
  matchesRoutineEvent,
  RoutineScheduler,
  type EventTriggerInput,
} from '../../proactivity/routines.ts'
import { isL4Record } from '../../security/http-csrf.ts'
import {
  ApiError,
  hasSessionToolPermission,
  headerValue,
  readJson,
  readJsonOptional,
  respond,
  type ApiRouteContext,
  type SuperAgentApiDeps,
} from '../context.ts'

function isResolvedModelFirstParty(deps: SuperAgentApiDeps, rawModel: string, runtimeId: string): boolean {
  const model = rawModel.trim()
  if (isExternalCliRuntime(runtimeId)) return false
  const router = deps.modelRouter ?? deps.modelRouters?.chief
  if (router) {
    try {
      const candidate = router.resolveRouteChain(chiefProviderModel(runtimeId, model) || undefined, 'normal')[0]
      if (!candidate || candidate.firstParty !== true) return false
      return true
    } catch {
      return false
    }
  }
  if (!model) return false
  if (isFirstPartyModelPrefix(model, deps.store.context.packRegistry.allFirstPartyModelPrefixes())) return true
  if (resolveProviderSensitivityCeiling(model, runtimeId, undefined, deps.store.context.packRegistry.allFirstPartyModelPrefixes()) === 'l4') return true
  return false
}

function validateSpecSecurityAndElevation(
  ctx: ApiRouteContext,
  params: { specId?: string; runtimeId: string; model: string; maxSensitivity: string; needsL4Elevation: boolean; needsSshElevation: boolean },
): { ok: true } | { ok: false; status: number; error: string; code: string } {
  const { deps, req, owner } = ctx
  const existing = params.specId ? deps.harness?.store.getAgentSpec(params.specId.trim(), { includeDeleted: true }) : null
  if (existing && existing.owner !== owner) {
    return { ok: false, status: 404, error: 'Agent spec not found', code: 'not_found' }
  }
  if (params.maxSensitivity === 'l4' && !isResolvedModelFirstParty(deps, params.model, params.runtimeId)) {
    return {
      ok: false,
      status: 403,
      error: `AgentSpec requesting maxSensitivity='l4' requires a firstParty model (got '${params.model || 'default'}')`,
      code: 'l4_requires_first_party_model',
    }
  }
  const caps: Array<'l4' | 'ssh_remote'> = []
  if (params.needsL4Elevation) caps.push('l4')
  if (params.needsSshElevation) caps.push('ssh_remote')
  if (caps.length === 0) return { ok: true }
  if (!deps.policyGate) {
    return {
      ok: false,
      status: 403,
      error: `UnifiedPolicyGate required for one-time owner_approved_elevation (${caps.join(', ')})`,
      code: 'owner_approved_elevation_required',
    }
  }
  const grantId = headerValue(req.headers['x-owner-elevation-grant'])
  const consumed = deps.policyGate.consumeAgentSpecElevation({
    owner,
    capabilities: caps,
    specId: params.specId,
    grantId,
  })
  if (!consumed.approved) {
    return {
      ok: false,
      status: 403,
      error: consumed.reason ?? 'One-time owner_approved_elevation required in UnifiedPolicyGate',
      code: 'owner_approved_elevation_required',
    }
  }
  return { ok: true }
}

export function readAgentSpecV4Fields(
  deps: SuperAgentApiDeps,
  specId: string,
): { effort?: AgentEffort; egress?: AgentSpecEgress } {
  return deps.store.ops.readAgentSpecV4Fields(specId)
}

export function writeAgentSpecV4Fields(
  deps: SuperAgentApiDeps,
  specId: string,
  effort: AgentEffort | undefined,
  egress: AgentSpecEgress | null | undefined,
): void {
  deps.store.ops.writeAgentSpecV4Fields(specId, effort, egress)
}

function resolveSpecScheduler(deps: SuperAgentApiDeps): RoutineScheduler {
  return deps.routineScheduler ?? RoutineScheduler.fromStore(deps.store, { nowMs: () => deps.clock.now().getTime() })
}

function computeEffectiveTools(spec: AgentSpec): string[] {
  const deny = new Set(spec.toolsDeny ?? [])
  return (spec.tools ?? []).filter(t => !deny.has(t))
}

function syncSpecAndBuildConfirmation(deps: SuperAgentApiDeps, spec: AgentSpec, owner: string, nowMs: number) {
  const scheduler = resolveSpecScheduler(deps)
  syncSpecTriggersWithScheduler(spec, { scheduler, nowMs: () => nowMs })
  const revision = deps.harness?.store.specRevisions.latest(owner, spec.specId)?.revision
  const effectiveRevision = revision ?? (spec as { version?: number }).version ?? 1
  const syncedRoutines = scheduler.listRoutines(owner, { state: 'active' }).filter(r => r.agentSpecId === spec.specId)
  return {
    revision,
    syncConfirmation: {
      synced: true as const,
      effectiveRevision,
      activeTriggerCount: syncedRoutines.length,
      activeTriggers: syncedRoutines.map(r => ({ routineId: r.routineId, kind: r.kind, scheduleExpr: r.scheduleExpr, state: r.state })),
      sandboxTier: spec.sandboxTier,
      effectiveTools: computeEffectiveTools(spec),
    },
  }
}

export async function handleHarnessSpecAndSessionRoutes(ctx: ApiRouteContext): Promise<boolean> {
  const { req, res, path, url, deps, auth, owner, now, nowMs } = ctx
  if (!deps.harness) return false
  const harness = deps.harness
  const publishChecked = (input: Parameters<typeof harness.defineAgent>[0]) => harness.defineAgent(input, checkedAgentSpecElevation)
  const handleSpecUpsert = async (urlSpecId?: string): Promise<boolean> => {
    if (!auth.isOwnerToken) {
      respond(res, 403, { error: 'Owner token required to write agent specs', code: 'owner_token_required' })
      return true
    }
    const parsed = harnessUpsertSpecRequest.safeParse(await readJson(req))
    if (!parsed.success) throw new ApiError(400, 'Invalid agent spec payload')
    const d = parsed.data
    const bodySpecId = d.spec_id ?? d.specId
    if (urlSpecId !== undefined && bodySpecId !== undefined && bodySpecId !== urlSpecId) {
      throw new ApiError(400, `spec_id '${bodySpecId}' does not match URL spec id '${urlSpecId}'`)
    }
    const targetSpecId = (urlSpecId ?? bodySpecId)?.trim()
    const reqRuntimeId = (d.runtime_id ?? d.runtimeId)!
    const reqMaxSens = d.max_sensitivity ?? d.maxSensitivity ?? 'normal'
    const gateCheck = validateSpecSecurityAndElevation(ctx, {
      specId: targetSpecId, runtimeId: reqRuntimeId, model: d.model ?? '', maxSensitivity: reqMaxSens,
      needsL4Elevation: reqMaxSens === 'l4',
      needsSshElevation: extractCanonicalRuntimeId(reqRuntimeId) === 'ssh_remote' || (d.sandbox_tier ?? d.sandboxTier) === 'ssh_remote',
    })
    if (!gateCheck.ok) { respond(res, gateCheck.status, { error: gateCheck.error, code: gateCheck.code }); return true }
    const normalizedEgress = normalizeEgressInput(d.egress)
    const spec = publishChecked({
      specId: targetSpecId, owner, name: d.name, role: d.role, runtimeId: reqRuntimeId, model: d.model ?? '',
      sandboxTier: d.sandbox_tier ?? d.sandboxTier ?? 'seatbelt_ro', maxSensitivity: reqMaxSens,
      systemPrompt: d.system_prompt ?? d.systemPrompt ?? '', tools: d.tools ?? [],
      ...(d.avatar !== undefined ? { avatar: d.avatar } : {}), ...(d.description !== undefined ? { description: d.description } : {}),
      ...(d.command !== undefined ? { command: d.command } : {}), ...(d.args !== undefined ? { args: d.args } : {}),
      ...((d.workspace_mode ?? d.workspaceMode) !== undefined ? { workspaceMode: (d.workspace_mode ?? d.workspaceMode) as WorkspaceMode } : {}),
      ...((d.default_cwd ?? d.defaultCwd) !== undefined ? { defaultCwd: d.default_cwd ?? d.defaultCwd } : {}),
      ...((d.workspace_permission ?? d.workspacePermission) !== undefined ? { workspacePermission: d.workspace_permission ?? d.workspacePermission } : {}),
      ...((d.memory_scope ?? d.memoryScope) !== undefined ? { memoryScope: d.memory_scope ?? d.memoryScope } : {}),
      ...(d.autonomy !== undefined ? { autonomy: d.autonomy } : {}),
      ...(d.budget !== undefined ? { budget: d.budget } : {}), ...(d.tools_deny ?? d.toolsDeny ? { toolsDeny: d.tools_deny ?? d.toolsDeny } : {}),
      ...(d.mcp_servers ?? d.mcpServers ? { mcpServers: d.mcp_servers ?? d.mcpServers } : {}), ...(d.skills ? { skills: d.skills } : {}),
      ...(d.triggers ? { triggers: d.triggers } : {}), ...((d.daily_checkins ?? d.dailyCheckins) !== undefined ? { dailyCheckins: d.daily_checkins ?? d.dailyCheckins } : {}),
      ...(d.effort !== undefined ? { effort: d.effort } : {}), ...(d.enabled !== undefined ? { enabled: d.enabled } : {}),
      ...(normalizedEgress !== undefined ? { egress: normalizedEgress } : {}),
    })
    writeAgentSpecV4Fields(deps, spec.specId, d.effort, normalizedEgress)
    const synced = deps.specSync ? deps.specSync.syncDbToFile(spec.specId).spec ?? spec : spec
    const { revision, syncConfirmation } = syncSpecAndBuildConfirmation(deps, synced, owner, nowMs)
    reply(res, createHarnessSpec, { revision, spec: { ...synced, ...readAgentSpecV4Fields(deps, synced.specId) }, syncConfirmation })
    return true
  }

  if (path.length === 4 && path[3] === 'specs') {
    if (req.method === 'GET') {
      const allSpecs = deps.harness.store.listAgentSpecs(owner)
      const visibleSpecs = (auth.isOwnerToken ? allSpecs : allSpecs.filter(s => !isL4Record(s)))
        .map(s => ({ ...s, ...readAgentSpecV4Fields(deps, s.specId) }))
      reply(res, listHarnessSpecs, { specs: visibleSpecs })
      return true
    }
    if (req.method === 'POST') return handleSpecUpsert()
    respond(res, 405, { error: 'Method not allowed' })
    return true
  }

  if (path.length === 5 && path[3] === 'specs' && path[4] === 'import') {
    if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
    if (!auth.isOwnerToken) {
      respond(res, 403, { error: 'Owner token required to import agent specs', code: 'owner_token_required' })
      return true
    }
    const body = importHarnessSpec.spec.body.safeParse(await readJson(req))
    if (!body.success) {
      throw new ApiError(400, body.error.issues[0]?.path[0] === 'markdown' ? 'Missing markdown content' : 'Invalid agent spec import payload')
    }
    if (!body.data.markdown.trim()) throw new ApiError(400, 'Missing markdown content')
    const fallbackSpecId = body.data.specId ?? body.data.spec_id
    const parsed = parseSpecMarkdown(body.data.markdown, { fallbackSpecId, defaultOwner: owner })
    const importGateCheck = validateSpecSecurityAndElevation(ctx, {
      specId: parsed.specId,
      runtimeId: parsed.runtimeId,
      model: parsed.model,
      maxSensitivity: parsed.maxSensitivity,
      needsL4Elevation: parsed.maxSensitivity === 'l4',
      needsSshElevation: extractCanonicalRuntimeId(parsed.runtimeId) === 'ssh_remote' || parsed.sandboxTier === 'ssh_remote',
    })
    if (!importGateCheck.ok) {
      respond(res, importGateCheck.status, { error: importGateCheck.error, code: importGateCheck.code })
      return true
    }
    const spec = publishChecked({
      specId: parsed.specId,
      owner,
      name: parsed.name,
      role: parsed.role,
      runtimeId: parsed.runtimeId,
      model: parsed.model,
      sandboxTier: parsed.sandboxTier,
      maxSensitivity: parsed.maxSensitivity,
      systemPrompt: parsed.systemPrompt,
      tools: parsed.tools,
      avatar: parsed.avatar,
      description: parsed.description,
      command: parsed.command,
      args: parsed.args,
      workspaceMode: parsed.workspaceMode as WorkspaceMode,
      defaultCwd: parsed.defaultCwd,
      workspacePermission: parsed.workspacePermission,
      memoryScope: parsed.memoryScope,
      autonomy: parsed.autonomy,
      budget: parsed.budget,
      toolsDeny: parsed.toolsDeny,
      mcpServers: parsed.mcpServers,
      skills: parsed.skills,
      triggers: parsed.triggers,
      dailyCheckins: parsed.dailyCheckins,
      ...(parsed.enabled !== undefined ? { enabled: parsed.enabled } : {}),
      ...(parsed.effort !== undefined ? { effort: parsed.effort } : {}),
      ...(parsed.egress !== undefined ? { egress: parsed.egress } : {}),
    })
    writeAgentSpecV4Fields(deps, spec.specId, parsed.effort, parsed.egress)
    const synced = deps.specSync ? deps.specSync.syncDbToFile(spec.specId).spec ?? spec : spec
    const { syncConfirmation } = syncSpecAndBuildConfirmation(deps, synced, owner, nowMs)
    reply(res, importHarnessSpec, { imported: true, spec: { ...synced, ...readAgentSpecV4Fields(deps, synced.specId) }, syncConfirmation })
    return true
  }

  if (path.length === 6 && path[3] === 'specs' && path[4] && (path[5] === 'revisions' || path[5] === 'rollback')) {
    if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required for revision history' }); return true }
    const specId = path[4]
    const live = deps.harness.store.getAgentSpec(specId)
    if (!live || live.owner !== owner) { respond(res, 404, { error: 'Agent spec not found' }); return true }
    const history = deps.harness.store.specRevisions
    if (path[5] === 'revisions' && req.method === 'GET') {
      reply(res, listHarnessSpecRevisions, { items: history.list(owner, specId) })
      return true
    }
    if (path[5] !== 'rollback' || req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
    const parsedBody = rollbackHarnessSpec.spec.body.safeParse(await readJson(req))
    if (!parsedBody.success) throw new ApiError(400, 'revision and expectedRevision must be integer revision numbers')
    const body = parsedBody.data
    const current = deps.harness.store.getAgentSpec(specId)
    if (current?.owner !== owner) { respond(res, 404, { error: 'Agent spec not found' }); return true }
    const latest = history.latest(owner, specId)
    if (latest?.revision !== body.expectedRevision) { respond(res, 409, { error: 'Revision changed', currentRevision: latest?.revision }); return true }
    const target = history.list(owner, specId).find(entry => entry.revision === body.revision)?.spec
    if (!target || target.deletedAt != null) { respond(res, 404, { error: 'Revision unavailable' }); return true }
    const check = validateSpecSecurityAndElevation(ctx, {
      specId, runtimeId: target.runtimeId, model: target.model, maxSensitivity: target.maxSensitivity,
      needsL4Elevation: target.maxSensitivity === 'l4' && current.maxSensitivity !== 'l4',
      needsSshElevation: (extractCanonicalRuntimeId(target.runtimeId) === 'ssh_remote' || target.sandboxTier === 'ssh_remote')
        && extractCanonicalRuntimeId(current.runtimeId) !== 'ssh_remote' && current.sandboxTier !== 'ssh_remote',
    })
    if (!check.ok) { respond(res, check.status, { error: check.error, code: check.code }); return true }
    const restored = publishChecked({ ...target, sourcePath: current.sourcePath, contentSha256: current.contentSha256 })
    const { revision, syncConfirmation } = syncSpecAndBuildConfirmation(deps, restored, owner, nowMs)
    reply(res, rollbackHarnessSpec, { spec: restored, revision, syncConfirmation })
    return true
  }

  if (path.length === 6 && path[3] === 'specs' && path[4] && path[5] === 'export') {
    if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
    const existing = deps.harness.store.getAgentSpec(path[4])
    if (!existing || existing.owner !== owner) {
      respond(res, 404, { error: 'Agent spec not found' })
      return true
    }
    if (!auth.isOwnerToken && isL4Record(existing)) {
      respond(res, 403, { error: 'L4 agent spec cannot be accessed with session_token', code: 'sensitivity_exceeded' })
      return true
    }
    const merged = { ...existing, ...readAgentSpecV4Fields(deps, existing.specId) }
    const markdown = serializeSpecMarkdown(merged)
    reply(res, exportHarnessSpec, { spec_id: merged.specId, markdown, spec: merged })
    return true
  }

  if (path.length === 6 && path[3] === 'specs' && path[4] && path[5] === 'dry-run') {
    if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
    const specId = path[4]
    const existing = deps.harness.store.getAgentSpec(specId)
    if (!existing || existing.owner !== owner) { respond(res, 404, { error: 'Agent spec not found' }); return true }
    if (!auth.isOwnerToken && isL4Record(existing)) {
      respond(res, 403, { error: 'L4 agent spec cannot be accessed with session_token', code: 'sensitivity_exceeded' })
      return true
    }
    const rawBody = await readJsonOptional(req)
    const parsedBody = dryRunHarnessSpec.spec.body.safeParse(rawBody)
    const invalid = parsedBody.success ? [] : parsedBody.error.issues.map(issue => issue.path[0])
    if (invalid.length > 0 && invalid[0] === undefined) throw new ApiError(400, 'Invalid dry-run payload')
    const requestOwner = (rawBody as { owner?: unknown }).owner
    if (invalid.includes('owner') || (typeof requestOwner === 'string' && requestOwner.trim() && requestOwner.trim() !== owner)) {
      respond(res, 403, { error: 'Owner mismatch in dry-run request' })
      return true
    }
    if (!parsedBody.success) {
      throw new ApiError(400, invalid[0] === 'event' ? 'dry-run event must be an object with string kind' : 'dry-run timestampMs must be a finite number')
    }
    const body = parsedBody.data
    const eventInput: EventTriggerInput | undefined = body.event
    const hasExplicitTs = body.timestampMs !== undefined
    const evalTs = body.timestampMs ?? nowMs
    const evaluateCron = hasExplicitTs || eventInput === undefined
    const persisted = resolveSpecScheduler(deps).listRoutines(existing.owner).filter(r => r.agentSpecId === specId)
    const candidates = persisted.length > 0 ? persisted : projectSpecTriggerRoutines(existing)
    const matchedRoutineIds: string[] = []
    if (existing.enabled !== false && existing.deletedAt == null) {
      for (const r of candidates) {
        if (r.state !== 'active') continue
        let hit = false
        if (r.kind === 'cron' && evaluateCron && r.scheduleExpr) {
          const tz = (typeof r.match?.timeZone === 'string' && r.match.timeZone) || deps.timeZone || 'UTC'
          hit = evaluateCronMatch(r.scheduleExpr, evalTs, tz).matches
        } else if ((r.kind === 'event' || r.kind === 'watch_diff') && eventInput) {
          hit = matchesRoutineEvent(r, eventInput)
        }
        if (hit) matchedRoutineIds.push(r.routineId)
      }
    }
    const effectiveRevision = deps.harness.store.specRevisions.latest(existing.owner, specId)?.revision
      ?? (existing as { version?: number }).version ?? 1
    reply(res, dryRunHarnessSpec, {
      ok: true, specId: existing.specId, effectiveRevision,
      matched: matchedRoutineIds.length > 0, matchedRoutineIds,
      sandboxTier: existing.sandboxTier, effectiveTools: computeEffectiveTools(existing),
    })
    return true
  }

  if (path.length === 5 && path[3] === 'specs' && path[4]) {
    const specId = path[4]
    const existing = deps.harness.store.getAgentSpec(specId)
    if (req.method === 'PUT' && !existing) return handleSpecUpsert(specId)
    if (!existing || existing.owner !== owner) {
      respond(res, 404, { error: 'Agent spec not found' })
      return true
    }
    if (req.method === 'GET') {
      if (!auth.isOwnerToken && isL4Record(existing)) {
        respond(res, 403, { error: 'L4 agent spec cannot be accessed with session_token', code: 'sensitivity_exceeded' })
        return true
      }
      reply(res, getHarnessSpec, { revision: deps.harness.store.specRevisions.latest(owner, specId)?.revision, spec: { ...existing, ...readAgentSpecV4Fields(deps, existing.specId) } })
      return true
    }
    if (req.method === 'PATCH' || req.method === 'PUT') {
      if (!auth.isOwnerToken) {
        respond(res, 403, { error: 'Owner token required to update agent specs', code: 'owner_token_required' })
        return true
      }
      const parsed = harnessPatchSpecRequest.safeParse(await readJson(req))
      if (!parsed.success) throw new ApiError(400, 'Invalid agent spec patch payload')
      const existing = deps.harness.store.getAgentSpec(specId)
      if (existing?.owner !== owner) { respond(res, 404, { error: 'Agent spec not found' }); return true }
      const expectedRevision = headerValue(req.headers['if-match'])
      if (expectedRevision !== undefined) {
        const revision = deps.harness.store.specRevisions.latest(owner, specId)?.revision
        if (expectedRevision !== String(revision) && expectedRevision !== `"${revision}"`) {
          respond(res, 409, { error: 'Revision changed', currentRevision: revision })
          return true
        }
      }
      const d = parsed.data
      const bodySpecId = d.spec_id ?? d.specId
      if (bodySpecId !== undefined && bodySpecId !== specId) {
        throw new ApiError(400, `spec_id '${bodySpecId}' does not match URL spec id '${specId}'`)
      }
      const nextRuntimeId = d.runtime_id ?? d.runtimeId ?? existing.runtimeId
      const nextModel = d.model ?? existing.model
      const nextMaxSens = d.max_sensitivity ?? d.maxSensitivity ?? existing.maxSensitivity
      const patchGateCheck = validateSpecSecurityAndElevation(ctx, {
        specId,
        runtimeId: nextRuntimeId,
        model: nextModel,
        maxSensitivity: nextMaxSens,
        needsL4Elevation: nextMaxSens === 'l4' && existing.maxSensitivity !== 'l4',
        needsSshElevation: (extractCanonicalRuntimeId(nextRuntimeId) === 'ssh_remote' || (d.sandbox_tier ?? d.sandboxTier ?? existing.sandboxTier) === 'ssh_remote') && extractCanonicalRuntimeId(existing.runtimeId) !== 'ssh_remote' && existing.sandboxTier !== 'ssh_remote',
      })
      if (!patchGateCheck.ok) {
        respond(res, patchGateCheck.status, { error: patchGateCheck.error, code: patchGateCheck.code })
        return true
      }
      const normalizedEgress = normalizeEgressInput(d.egress)
      const spec = publishChecked({
        specId,
        owner,
        name: d.name ?? existing.name,
        role: d.role ?? existing.role,
        runtimeId: nextRuntimeId,
        model: nextModel,
        sandboxTier: d.sandbox_tier ?? d.sandboxTier ?? existing.sandboxTier,
        maxSensitivity: d.max_sensitivity ?? d.maxSensitivity ?? existing.maxSensitivity,
        systemPrompt: d.system_prompt ?? d.systemPrompt ?? existing.systemPrompt,
        tools: d.tools ?? existing.tools,
        avatar: d.avatar !== undefined ? d.avatar : existing.avatar,
        description: d.description !== undefined ? d.description : existing.description,
        command: d.command,
        args: d.args,
        workspaceMode: (d.workspace_mode ?? d.workspaceMode ?? existing.workspaceMode) as WorkspaceMode | undefined,
        defaultCwd: (d.default_cwd ?? d.defaultCwd) !== undefined ? (d.default_cwd ?? d.defaultCwd) : existing.defaultCwd,
        workspacePermission: d.workspace_permission ?? d.workspacePermission ?? existing.workspacePermission,
        memoryScope: d.memory_scope ?? d.memoryScope ?? existing.memoryScope,
        autonomy: d.autonomy ?? existing.autonomy,
        budget: d.budget !== undefined ? d.budget : existing.budget,
        toolsDeny: d.tools_deny ?? d.toolsDeny ?? existing.toolsDeny,
        mcpServers: d.mcp_servers ?? d.mcpServers ?? existing.mcpServers,
        skills: d.skills ?? existing.skills,
        triggers: d.triggers ?? existing.triggers,
        dailyCheckins: d.daily_checkins ?? d.dailyCheckins ?? existing.dailyCheckins,
        ...(d.effort !== undefined ? { effort: d.effort } : {}),
        ...(d.enabled !== undefined ? { enabled: d.enabled } : {}),
        ...(normalizedEgress !== undefined ? { egress: normalizedEgress } : {}),
      })
      writeAgentSpecV4Fields(deps, spec.specId, d.effort, normalizedEgress)
      const synced = deps.specSync ? deps.specSync.syncDbToFile(spec.specId).spec ?? spec : spec
      const { revision, syncConfirmation } = syncSpecAndBuildConfirmation(deps, synced, owner, nowMs)
      reply(res, updateHarnessSpec, { revision, spec: { ...synced, ...readAgentSpecV4Fields(deps, synced.specId) }, syncConfirmation })
      return true
    }
    if (req.method === 'DELETE') {
      if (!auth.isOwnerToken) {
        respond(res, 403, { error: 'Owner token required to delete agent specs', code: 'owner_token_required' })
        return true
      }
      if (isChiefSpec(existing)) {
        respond(res, 409, { error: 'The Chief cannot be deleted. Disable it in settings instead.', code: 'chief_spec_required' })
        return true
      }
      if (!deps.specSync) {
        respond(res, 503, { error: 'Assistant deletion is unavailable on this host' })
        return true
      }
      if (!deps.specSync.deleteSpec(specId, { soft: true, nowMs })) {
        respond(res, 404, { error: 'Agent spec not found' })
        return true
      }
      reply(res, deleteHarnessSpec, { deleted: true, spec_id: specId })
      return true
    }
    respond(res, 405, { error: 'Method not allowed' })
    return true
  }

  if (path.length === 6 && path[3] === 'sessions' && path[4] && path[5] === 'steer') {
    if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
    if (!auth.isOwnerToken) {
      respond(res, 403, { error: 'Owner token required to steer sessions via HTTP', code: 'owner_token_required' })
      return true
    }
    const existingSess = deps.harness.store.getSession(path[4])
    const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
    if (!existingSess || !parentRun || parentRun.owner !== owner) {
      respond(res, 404, { error: 'Harness session not found' })
      return true
    }
    const parsed = harnessSteerRequest.safeParse(await readJson(req))
    if (!parsed.success) throw new ApiError(400, 'Invalid steer payload')
    const action = parsed.data.action ?? 'steer'
    const session = action === 'interrupt'
      ? await deps.harness.interruptSession(existingSess.sessionId, parsed.data.message)
      : await deps.harness.steerSession(
          existingSess.sessionId,
          parsed.data.message,
          action,
        )
    reply(res, steerHarnessSession, { ok: true, session })
    return true
  }

  if (path.length === 6 && path[3] === 'sessions' && path[4] && path[5] === 'model') {
    if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
    if (!hasSessionToolPermission(auth, ['harness_control'])) {
      respond(res, 403, { error: 'Session token lacks harness_control permission', code: 'tool_not_allowed' })
      return true
    }
    const existingSess = deps.harness.store.getSession(path[4])
    const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
    if (!existingSess || !parentRun || parentRun.owner !== owner) {
      respond(res, 404, { error: 'Harness session not found' })
      return true
    }
    if (!auth.isOwnerToken && auth.sessionClaims?.runId !== existingSess.runId) {
      respond(res, 403, { error: 'Session token runId mismatch', code: 'run_mismatch' })
      return true
    }
    const parsed = harnessSwitchModelRequest.safeParse(await readJson(req))
    if (!parsed.success) throw new ApiError(400, 'Invalid switch-model payload')
    const targetModel = (parsed.data.model ?? parsed.data.targetModel ?? parsed.data.target_model)!
    const targetCeiling =
      parsed.data.provider_ceiling ??
      parsed.data.providerCeiling ??
      parsed.data.targetProviderCeiling
    const session = deps.harness.switchModel({
      sessionId: existingSess.sessionId,
      targetModel,
      targetProviderCeiling: targetCeiling,
    })
    reply(res, switchHarnessSessionModel, { session })
    return true
  }

  if (path.length === 6 && path[3] === 'sessions' && path[4] && path[5] === 'resume') {
    if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
    if (!hasSessionToolPermission(auth, ['harness_control'])) {
      respond(res, 403, { error: 'Session token lacks harness_control permission', code: 'tool_not_allowed' })
      return true
    }
    const existingSess = deps.harness.store.getSession(path[4])
    const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
    if (!existingSess || !parentRun || parentRun.owner !== owner) {
      respond(res, 404, { error: 'Harness session not found' })
      return true
    }
    if (!auth.isOwnerToken && auth.sessionClaims?.runId !== existingSess.runId) {
      respond(res, 403, { error: 'Session token runId mismatch', code: 'run_mismatch' })
      return true
    }
    const session = await deps.harness.resumeSession(existingSess.sessionId)
    reply(res, resumeHarnessSession, { ok: true, session })
    return true
  }

  if (path.length === 6 && path[3] === 'sessions' && path[4] && path[5] === 'kill') {
    if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
    if (!auth.isOwnerToken) {
      respond(res, 403, { error: 'Owner token required to kill sessions', code: 'owner_token_required' })
      return true
    }
    const existingSess = deps.harness.store.getSession(path[4])
    const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
    if (!existingSess || !parentRun || parentRun.owner !== owner) {
      respond(res, 404, { error: 'Harness session not found' })
      return true
    }
    const parsed = harnessKillSessionRequest.safeParse(await readJsonOptional(req))
    if (!parsed.success) throw new ApiError(400, 'Invalid kill payload')
    const stopped = await deps.harness.killSession(existingSess.sessionId, {
      reason: parsed.data.reason,
      cascadeChildren: parsed.data.cascade_children ?? parsed.data.cascadeChildren,
    })
    reply(res, killHarnessSession, { ok: true, stopped_sessions: stopped, session: stopped[0] ?? null })
    return true
  }

  if (path.length === 6 && path[3] === 'sessions' && path[4] && path[5] === 'rollback') {
    if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
    if (!auth.isOwnerToken) { respond(res, 403, { error: 'Owner token required' }); return true }
    const session = deps.harness.store.getSession(path[4])
    if (!session || deps.harness.store.getRun(session.runId)?.owner !== owner) throw new ApiError(404, 'Session not found')
    const parsed = rollbackHarnessCheckpoint.spec.body.safeParse(await readJson(req))
    if (!parsed.success) throw new ApiError(400, 'Missing or invalid checkpoint')
    if (session.hasLiveExec || session.state === 'running') throw new ApiError(409, 'Session is still running')
    try {
      const checkpoint = await deps.harness.store.workspaceCheckpoints.rollback(
        session.sessionId, parsed.data.checkpointId, session.worktreePath ?? session.cwd,
      )
      reply(res, rollbackHarnessCheckpoint, { checkpoint })
    } catch (error) {
      if (error instanceof CheckpointConflict) {
        respond(res, 409, { error: 'Workspace changed', code: 'checkpoint_conflict', files: error.files })
      } else if (error instanceof CheckpointBusy) {
        respond(res, 409, { error: 'Checkpoint unavailable', code: 'checkpoint_busy' })
      } else throw error
    }
    return true
  }

  if (path.length === 6 && path[3] === 'sessions' && path[4] && path[5] === 'transcript') {
    if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
    if (!hasSessionToolPermission(auth, ['harness_control', 'harness_read', 'read_board'])) {
      respond(res, 403, { error: 'Session token lacks transcript read permission', code: 'tool_not_allowed' })
      return true
    }
    const existingSess = deps.harness.store.getSession(path[4])
    const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
    if (!existingSess || !parentRun || parentRun.owner !== owner) {
      respond(res, 404, { error: 'Harness session not found' })
      return true
    }
    if (!auth.isOwnerToken && (auth.sessionClaims?.runId !== existingSess.runId || isL4Record(existingSess))) {
      respond(res, 403, { error: 'Forbidden for L4 or foreign session', code: 'sensitivity_exceeded' })
      return true
    }
    const transcript = deps.harness.store.loadTranscript(existingSess.sessionId)
    const checkpoints = deps.harness.store.listToolCheckpoints(existingSess.sessionId)
    const workspaceCheckpoint = auth.isOwnerToken ? deps.harness.store.workspaceCheckpoints.latest(existingSess.sessionId) : null
    reply(res, getHarnessSessionTranscript, { session_id: existingSess.sessionId, transcript, checkpoints, workspaceCheckpoint })
    return true
  }

  if (path.length === 6 && path[3] === 'sessions' && path[4] && path[5] === 'diff') {
    if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
    if (!hasSessionToolPermission(auth, ['harness_control', 'harness_read', 'diff_read'])) {
      respond(res, 403, { error: 'Session token lacks diff read permission', code: 'tool_not_allowed' })
      return true
    }
    const existingSess = deps.harness.store.getSession(path[4])
    const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
    if (!existingSess || !parentRun || parentRun.owner !== owner) {
      respond(res, 404, { error: 'Harness session not found' })
      return true
    }
    if (!auth.isOwnerToken && (auth.sessionClaims?.runId !== existingSess.runId || isL4Record(existingSess))) {
      respond(res, 403, { error: 'Forbidden for L4 or foreign session', code: 'sensitivity_exceeded' })
      return true
    }
    if (!deps.diffService) {
      respond(res, 503, { error: 'DiffService is not configured on this host' })
      return true
    }
    const diff = deps.diffService.getSessionDiff(existingSess.sessionId)
    const notes = deps.diffService.listDiffNotes(existingSess.sessionId)
    reply(res, getHarnessSessionDiff, { ...diff, notes })
    return true
  }

  if (path.length === 6 && path[3] === 'sessions' && path[4] && path[5] === 'diff-notes') {
    if (!hasSessionToolPermission(auth, ['harness_control', 'harness_read', 'diff_read', 'diff_note'])) {
      respond(res, 403, { error: 'Session token lacks diff-notes permission', code: 'tool_not_allowed' })
      return true
    }
    const existingSess = deps.harness.store.getSession(path[4])
    const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
    if (!existingSess || !parentRun || parentRun.owner !== owner) {
      respond(res, 404, { error: 'Harness session not found' })
      return true
    }
    if (!auth.isOwnerToken && (auth.sessionClaims?.runId !== existingSess.runId || isL4Record(existingSess))) {
      respond(res, 403, { error: 'Forbidden for L4 or foreign session', code: 'sensitivity_exceeded' })
      return true
    }
    if (!deps.diffService) {
      respond(res, 503, { error: 'DiffService is not configured on this host' })
      return true
    }
    if (req.method === 'GET') {
      const rawStatus = url.searchParams.get('status')
      const status = rawStatus === 'pending' || rawStatus === 'sent' || rawStatus === 'resolved'
        ? rawStatus
        : undefined
      const notes = deps.diffService.listDiffNotes(existingSess.sessionId, status ? { status } : undefined)
      reply(res, listHarnessDiffNotes, { notes })
      return true
    }
    if (req.method === 'POST') {
      if (!auth.isOwnerToken) {
        respond(res, 403, { error: 'Owner token required to create diff-notes', code: 'owner_token_required' })
        return true
      }
      const parsed = harnessDiffNoteCreateRequest.safeParse(await readJson(req))
      if (!parsed.success) throw new ApiError(400, 'Invalid diff-note payload')
      const d = parsed.data
      const filePath = d.file_path ?? d.filePath
      const startLine = d.start_line ?? d.startLine ?? 1
      const endLine = d.end_line ?? d.endLine ?? startLine
      if (!filePath) throw new ApiError(400, 'file_path is required')
      const note = deps.diffService.addDiffNote({
        sessionId: existingSess.sessionId,
        filePath,
        startLine,
        endLine,
        body: d.body,
        diffIdentity: d.diff_identity ?? d.diffIdentity,
      })
      const feedbackPayload = {
        noteId: note.noteId,
        sessionId: existingSess.sessionId,
        runId: parentRun.runId,
        filePath,
        lineStart: startLine,
        lineEnd: endLine,
        comment: d.body,
      }
      if (deps.policyGate) {
        deps.policyGate.recordLearningSignal({
          owner,
          kind: 'code_review_feedback',
          scopeKey: `repo:${filePath}`,
          brain: 'work',
          sensitivity: 'normal',
          payload: feedbackPayload,
          nowMs,
        })
      } else if (deps.memoryRouter) {
        deps.memoryRouter.claims.recordLearningSignal({
          owner,
          kind: 'code_review_feedback',
          scopeKey: `repo:${filePath}`,
          brain: 'work',
          sensitivity: 'normal',
          payload: feedbackPayload,
          createdAt: now.toISOString(),
        })
      }
      reply(res, createHarnessDiffNote, { note })
      return true
    }
    respond(res, 405, { error: 'Method not allowed' })
    return true
  }

  if (path.length === 7 && path[3] === 'sessions' && path[4] && path[5] === 'diff-notes' && path[6] === 'send') {
    if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
    if (!auth.isOwnerToken) {
      respond(res, 403, { error: 'Owner token required to send diff-notes', code: 'owner_token_required' })
      return true
    }
    const existingSess = deps.harness.store.getSession(path[4])
    const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
    if (!existingSess || !parentRun || parentRun.owner !== owner) {
      respond(res, 404, { error: 'Harness session not found' })
      return true
    }
    if (!deps.diffService) {
      respond(res, 503, { error: 'DiffService is not configured on this host' })
      return true
    }
    const parsed = harnessDiffNoteSendRequest.safeParse(await readJsonOptional(req))
    if (!parsed.success) throw new ApiError(400, 'Invalid send diff-notes payload')
    const noteIds = parsed.data.note_ids ?? parsed.data.noteIds
    const sent = await deps.diffService.sendDiffNotesToAgent(
      existingSess.sessionId,
      async (sid, prompt) => {
        await deps.harness!.steerSession(sid, prompt, 'steer')
      },
      noteIds ? { noteIds } : undefined,
    )
    reply(res, sendHarnessDiffNotes, {
      sent_count: sent.sentCount,
      note_ids: sent.noteIds,
      prompt: sent.prompt,
    })
    return true
  }

  return false
}
