import { dispatchSessionId } from '../../sessions/memory.ts'
import type { UnifiedPolicyGate } from '../../policy/gate.ts'
import { isAcpAdapterId, type SandboxTier } from '../../runtime/types.ts'
import type { WorkspaceMode as WorkspaceModeV4 } from '../agent-spec.ts'
import { chiefSpecId } from '../chief-spec.ts'
import { assertAgentWorkspace } from '../spawner-policy.ts'
import {
  extractCanonicalRuntimeId,
  isExternalCliRuntime,
  isFirstPartyModelPrefix,
  isSensitivityPermitted,
  normalizeTaintTags,
  resolveProviderSensitivityCeiling,
  sensitivityFromTaintTags,
  type AgentSpec,
  type HardWriteGateKind,
  type HarnessEvent,
  type HarnessRun,
  type HarnessSession,
  type HarnessState,
  type HarnessTrustTag,
  type ProviderCeiling,
  type SessionKind,
  type WorkspaceMode,
} from '../schema.ts'
import type { AgentSpecSyncService } from '../spec-sync.ts'
import { sha256Hex, type HarnessStore } from '../store.ts'
import { DEFAULT_SESSION_BUDGET_TOKENS } from '../store/sessions-and-tasks.ts'
import {
  HarnessPolicyError,
  type HarnessCoreState,
  type OutboundDispatchResult,
  type StartRunInput,
} from '../types.ts'

export function startRunWithRootSession(
  core: HarnessCoreState,
  input: StartRunInput,
): { run: HarnessRun; rootSession: HarnessSession | null } {
  const now = core.nowMs()
  const run = core.store.createRun({
    runId: input.runId,
    owner: input.owner,
    title: input.title,
    goal: input.goal ?? '',
    state: 'running',
    originStream: input.originStream ?? null,
    originRef: input.originRef ?? null,
    maxDepth: input.maxDepth ?? 2,
    maxChildren: input.maxChildren ?? 6,
    budgetTokens: input.budgetTokens ?? DEFAULT_SESSION_BUDGET_TOKENS,
    nowMs: now,
  })

  core.emitAndRecordEvent({
    runId: run.runId,
    kind: 'run.started',
    payload: { owner: run.owner, title: run.title, maxDepth: run.maxDepth, maxChildren: run.maxChildren },
    nowMs: now,
    canonicalSse: {
      event: 'run.state',
      payload: { state: 'running', title: run.title },
    },
  })

  if (!input.rootSession) {
    return { run, rootSession: null }
  }

  const activeGlobal = core.store.countActiveGlobalSessions()
  if (activeGlobal >= core.maxConcurrentSessions) {
    throw new HarnessPolicyError(
      'concurrency_exceeded',
      'I5',
      `Global active session cap (${core.maxConcurrentSessions}) reached`,
    )
  }

  const rs = input.rootSession
  const runtimeId = rs.runtimeId ?? 'internal'
  core.assertKnownRuntimeId(runtimeId)
  const workspaceMode: WorkspaceMode | WorkspaceModeV4 = rs.workspaceMode ?? 'inherit'
  core.validateWorkspaceMode(workspaceMode)
  const defaultPortModel = (core.modelPort as { model?: string } | undefined)?.model?.trim()
  const adapterId = core.resolveRuntimeAdapter(runtimeId)?.id ?? extractCanonicalRuntimeId(runtimeId)
  const model = rs.model?.trim() || (isAcpAdapterId(adapterId)
    ? ''
    : defaultPortModel && isFirstPartyModelPrefix(defaultPortModel, core.store.packRegistry?.allFirstPartyModelPrefixes()) ? defaultPortModel : 'internal/default')
  const providerCeiling = resolveProviderSensitivityCeiling(model, runtimeId, rs.providerCeiling, core.store.packRegistry?.allFirstPartyModelPrefixes())
  const taintTags = normalizeTaintTags(rs.taintTags)
  const effectiveSens = sensitivityFromTaintTags(taintTags, rs.maxSensitivity ?? 'normal')
  if (isExternalCliRuntime(runtimeId) && effectiveSens === 'l4') {
    throw new HarnessPolicyError(
      'taint_violation',
      'I3',
      `External CLI runtime '${runtimeId}' cannot start with L4 sensitivity`,
      'L2',
    )
  }
  if (!isSensitivityPermitted(effectiveSens, providerCeiling)) {
    throw new HarnessPolicyError(
      'taint_violation',
      'I3',
      `Root session sensitivity '${effectiveSens}' exceeds provider ceiling '${providerCeiling}'`,
    )
  }

  const sandboxTier: SandboxTier =
    rs.sandboxTier ?? (isExternalCliRuntime(runtimeId) ? 'seatbelt_ro' : 'seatbelt_rw')
  core.validateSandboxFloor(runtimeId, sandboxTier)

  const role = rs.role ?? 'coordinator'
  const kind: SessionKind =
    rs.kind ??
    (role === 'chief'
      ? 'chief'
      : role === 'chief_coordinator' || role === 'coordinator'
        ? 'coordinator'
        : role === 'helper'
          ? 'helper'
          : 'worker')
  const initialRootState: HarnessState =
    role === 'chief_coordinator' || kind === 'chief' ? 'waiting' : 'running'

  const spec = rs.agentSpecId ? core.store.getAgentSpec(rs.agentSpecId) : null
  const cwd = core.resolveCwd({
    owner: run.owner, cwd: rs.cwd, defaultCwd: spec?.owner === run.owner ? spec.defaultCwd : undefined,
  })
  assertAgentWorkspace(core, cwd)
  const rootSession = core.store.createSession({
    sessionId: rs.sessionId,
    runId: run.runId,
    parentSessionId: null,
    depth: 0,
    agentSpecId: rs.agentSpecId ?? null,
    kind,
    runtimeId,
    model,
    providerCeiling,
    role,
    workspaceMode,
    cwd,
    sandboxTier,
    nativeSessionId: rs.nativeSessionId ?? null,
    bootEpoch: core.bootEpoch,
    taintTags,
    maxSensitivity: effectiveSens,
    autonomy: rs.autonomy ?? 'ask',
    budgetTokens: rs.budgetTokens ?? run.budgetTokens,
    state: initialRootState,
    hasLiveExec: false,
    nowMs: now,
  })

  core.progress.set(rootSession.sessionId, {
    lastProgressAt: now,
    lastSignature: 'created',
    noProgressPolls: 0,
  })

  core.emitAndRecordEvent({
    runId: run.runId,
    sessionId: rootSession.sessionId,
    kind: 'session.started',
    taintTags: rootSession.taintTags,
    payload: {
      depth: 0,
      kind: rootSession.kind,
      role: rootSession.role,
      runtimeId: rootSession.runtimeId,
      productSessionId: dispatchSessionId({
        run, session: rootSession, explicitWorkspace: Boolean(rs.cwd?.trim()), resolveStreamSession: core.resolveStreamSession,
      }),
      model: rootSession.model,
    },
    nowMs: now,
    canonicalSse: {
      event: 'session.created',
      payload: {
        sessionId: rootSession.sessionId,
        kind: rootSession.kind,
        role: rootSession.role,
        state: rootSession.state,
      },
    },
  })

  return { run, rootSession }
}

export function isFirstPartyAgentSpecModel(params: {
  firstPartyPrefixes?: readonly string[]
  runtimeId: string
  model?: string | null
  modelPort?: { model?: string; firstParty?: boolean }
  firstPartyModel?: boolean
}): boolean {
  if (isExternalCliRuntime(params.runtimeId)) return false
  const model = (params.model ?? '').trim()
  if (!model) {
    if (params.firstPartyModel !== undefined) return params.firstPartyModel === true
    if (params.modelPort && 'firstParty' in params.modelPort) {
      return params.modelPort.firstParty === true
    }
    return false
  }
  if (params.modelPort && params.modelPort.model === model && 'firstParty' in params.modelPort) {
    return params.modelPort.firstParty === true
  }
  if (isFirstPartyModelPrefix(model, params.firstPartyPrefixes)) return true
  if (
    params.firstPartyModel !== false
    && params.modelPort?.firstParty !== false
    && resolveProviderSensitivityCeiling(model, params.runtimeId, undefined, params.firstPartyPrefixes) === 'l4'
  ) {
    return true
  }
  return false
}

export function enforceAgentSpecElevation(params: {
  store: HarnessStore
  policyGate?: UnifiedPolicyGate
  owner: string
  specId?: string
  runtimeId: string
  sandboxTier: SandboxTier
  model?: string
  maxSensitivity?: ProviderCeiling
  modelPort?: { model?: string; firstParty?: boolean }
  firstPartyModel?: boolean
  grantId?: string
  requirePolicyGate?: boolean
  skipGrantConsume?: boolean
}): void {
  const reqSens = params.maxSensitivity ?? 'normal'
  const canonicalRuntime = extractCanonicalRuntimeId(params.runtimeId)
  const existing = params.specId ? params.store.getAgentSpec(params.specId) : null

  if (reqSens === 'l4') {
    const isFp = isFirstPartyAgentSpecModel({
      firstPartyPrefixes: params.store.packRegistry?.allFirstPartyModelPrefixes(),
      runtimeId: params.runtimeId,
      model: params.model ?? existing?.model ?? '',
      modelPort: params.modelPort,
      firstPartyModel: params.firstPartyModel,
    })
    if (!isFp) {
      throw new HarnessPolicyError(
        'taint_violation',
        'I3',
        `l4_requires_first_party_model: AgentSpec requesting maxSensitivity='l4' requires a firstParty model (got '${params.model || 'default'}')`,
        'L1',
      )
    }
  }

  if (params.skipGrantConsume) return

  const needsL4Elevation = reqSens === 'l4' && existing?.maxSensitivity !== 'l4'
  const reqSsh = canonicalRuntime === 'ssh_remote' || params.sandboxTier === 'ssh_remote'
  const existingSsh = existing
    ? extractCanonicalRuntimeId(existing.runtimeId) === 'ssh_remote' || existing.sandboxTier === 'ssh_remote'
    : false
  const needsSshElevation = reqSsh && !existingSsh

  const caps: Array<'l4' | 'ssh_remote'> = []
  if (needsL4Elevation) caps.push('l4')
  if (needsSshElevation) caps.push('ssh_remote')
  if (caps.length === 0) return

  if (!params.policyGate) {
    if (params.requirePolicyGate) {
      throw new HarnessPolicyError(
        'privilege_escalation',
        'I4',
        `owner_approved_elevation_required: UnifiedPolicyGate required for one-time owner_approved_elevation (${caps.join(', ')})`,
      )
    }
    return
  }

  const consumed = params.policyGate.consumeAgentSpecElevation({
    owner: params.owner,
    capabilities: caps,
    specId: params.specId,
    grantId: params.grantId,
  })
  if (!consumed.approved) {
    throw new HarnessPolicyError(
      'privilege_escalation',
      'I4',
      `owner_approved_elevation_required: ${consumed.reason ?? `One-time owner_approved_elevation required in UnifiedPolicyGate (${caps.join(', ')})`}`,
    )
  }
}

export const checkedAgentSpecElevation = Symbol('checked agent spec elevation')
export type AgentSpecElevationCheck = typeof checkedAgentSpecElevation | 'required'

export function defineAgentSpecWithSync(
  core: HarnessCoreState,
  specSync: AgentSpecSyncService | undefined,
  input: Parameters<HarnessStore['upsertAgentSpec']>[0] & { runId?: string; sessionId?: string },
  elevation?: AgentSpecElevationCheck,
): AgentSpec {
  if (input.specId) input = { ...input, specId: input.specId.trim() }
  if (input.sessionId) {
    const caller = core.store.getSession(input.sessionId)
    if (caller && (caller.kind === 'helper' || caller.role === 'helper')) {
      throw new HarnessPolicyError(
        'privilege_escalation',
        'I4',
        `Ephemeral helper session '${caller.sessionId}' cannot create or modify AgentSpecs`,
      )
    }
  }
  if (input.sessionId || input.runId) {
    if (input.specId === chiefSpecId(input.owner)) {
      throw new HarnessPolicyError('privilege_escalation', 'I4', 'Only the owner can edit the Chief spec')
    }
    const actor = input.sessionId ? core.store.getSession(input.sessionId) : null
    const run = core.store.getRun(input.runId ?? actor?.runId ?? '')
    if (!run || run.owner !== input.owner || (input.sessionId && actor?.runId !== run.runId)) {
      throw new HarnessPolicyError('privilege_escalation', 'I4', 'Invalid AgentSpec delegation context')
    }
    const previous = input.specId ? core.store.getAgentSpec(input.specId, { includeDeleted: true }) : null
    const parent = actor ? core.store.executionSpec(actor) : null
    const requested = input.tools ?? previous?.tools ?? parent?.tools ?? []
    const authority = previous?.tools ?? parent?.tools ?? []
    const covers = (name: string, pattern: string) => pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern
    const expandsTools = authority.length > 0 && !authority.includes('*') &&
      (!requested.length || requested.some(name => !authority.some(pattern => covers(name, pattern))))
    const removesDeny = (previous?.toolsDeny ?? []).some(name => input.toolsDeny && !input.toolsDeny.includes(name))
    const differentGrant = ['egress', 'mcpServers', 'skills', 'workspacePermission', 'command', 'args'] as const
    const extendsAccess = differentGrant.some(field => {
      const proposed = input[field]
      if (proposed == null || (Array.isArray(proposed) && !proposed.length)) return false
      if (field === 'workspacePermission' && ['ask','read_only','read-only'].includes(String(proposed))) return false
      return JSON.stringify(proposed) !== JSON.stringify(previous?.[field] ?? parent?.[field])
    })
    const currentMemory = previous?.memoryScope ?? parent?.memoryScope ?? 'work'
    const changesMemory = input.memoryScope && input.memoryScope !== currentMemory && !['none', 'isolated', 'run'].includes(input.memoryScope)
    const grantsSend = input.autonomy && input.autonomy !== 'observe' && input.autonomy !== (previous?.autonomy ?? parent?.autonomy ?? 'ask')
    if (expandsTools || removesDeny || extendsAccess || changesMemory || grantsSend) {
      throw new HarnessPolicyError('privilege_escalation', 'I4', 'Publish this access change from owner AgentSpec settings')
    }
    // A missing tool list is unrestricted in storage. Preserve the actual delegated ceiling.
    if (!input.tools && requested.length) input = { ...input, tools: requested }
    if (!previous && parent) {
      input = { ...input, memoryScope: input.memoryScope ?? currentMemory,
        autonomy: input.autonomy ?? parent.autonomy, toolsDeny: [...new Set([...(input.toolsDeny ?? []), ...(parent.toolsDeny ?? [])])] }
    }
  }
  const mustRequireGate = elevation === 'required' || Boolean(input.runId || input.sessionId)
  const modelPort = core.modelPort as { model?: string; firstParty?: boolean } | undefined
  if (elevation !== checkedAgentSpecElevation && (core.policyGate || mustRequireGate)) {
    enforceAgentSpecElevation({
      store: core.store,
      policyGate: core.policyGate,
      owner: input.owner,
      specId: input.specId,
      runtimeId: input.runtimeId,
      sandboxTier: input.sandboxTier,
      model: input.model,
      maxSensitivity: input.maxSensitivity,
      modelPort,
      requirePolicyGate: mustRequireGate,
    })
  }
  const now = core.nowMs()
  const spec = core.store.upsertAgentSpec({ ...input, nowMs: now })
  const synced = specSync ? (specSync.syncDbToFile(spec.specId).spec ?? spec) : spec
  if (input.runId) {
    core.emitAndRecordEvent({
      runId: input.runId,
      sessionId: input.sessionId ?? null,
      kind: 'agent_spec.defined',
      payload: { specId: synced.specId, name: synced.name, role: synced.role, runtimeId: synced.runtimeId },
      nowMs: now,
    })
  }
  return synced
}

export async function executeExternalActionBoundary(
  core: HarnessCoreState,
  input: {
    runId: string
    sessionId: string
    actionKey: string
    payload: unknown
    idempotencyKey?: string
  },
): Promise<OutboundDispatchResult> {
  const now = core.nowMs()
  const run = core.store.getRun(input.runId)
  if (!run) {
    throw new HarnessPolicyError('not_found', 'I2', `Run not found: ${input.runId}`)
  }
  if (run.outboxFrozen || run.state === 'stopped') {
    throw new HarnessPolicyError(
      'outbox_frozen',
      'I2',
      `Outbox is frozen for run '${run.runId}'; irreversible external actions are blocked`,
    )
  }
  const session = core.store.getSession(input.sessionId)
  if (!session || session.runId !== run.runId) {
    throw new HarnessPolicyError('not_found', 'I2', `Session not found in run: ${input.sessionId}`)
  }
  if (session.state === 'stopped') {
    throw new HarnessPolicyError('invalid_state', 'I2', 'Stopped session cannot dispatch external actions')
  }
  if (core.outboundGate && core.outboundGate.getStop(run.owner).stopped) {
    throw new HarnessPolicyError('outbox_frozen', 'I2', `Global OutboundGate is stopped for owner '${run.owner}'`)
  }

  const idempotencyKey =
    input.idempotencyKey?.trim() || `harness:${run.runId}:${session.sessionId}:${input.actionKey}`

  if (!core.outboundExecutor) {
    throw new HarnessPolicyError(
      'outbox_frozen',
      'I2',
      'No OutboundGate / OutboundExecutor configured; failing closed for irreversible external action',
    )
  }

  const result = await core.outboundExecutor(
    {
      runId: run.runId,
      sessionId: session.sessionId,
      actionKey: input.actionKey,
      idempotencyKey,
      payload: input.payload,
    },
    run,
    session,
  )

  core.emitAndRecordEvent({
    runId: run.runId,
    sessionId: session.sessionId,
    kind: 'outbound.dispatched',
    taintTags: session.taintTags,
    payload: {
      actionKey: input.actionKey,
      idempotencyKey: result.idempotencyKey,
      dispatched: result.dispatched,
      requiresHumanApproval: result.requiresHumanApproval ?? false,
    },
    artifactSha256: sha256Hex(input.payload),
    nowMs: now,
  })

  return result
}

export function checkHardWriteGate(
  core: HarnessCoreState,
  input: {
    runId: string
    sessionId?: string
    targetPath: string
    gateKind?: HardWriteGateKind
    sourceTrustTag?: HarnessTrustTag
    ownerApproved?: boolean
  },
): void {
  const now = core.nowMs()
  let gateKind: HardWriteGateKind | undefined = input.gateKind

  if (!gateKind) {
    const lowerPath = input.targetPath.toLowerCase()
    if (
      lowerPath.includes('soul.md') ||
      lowerPath.endsWith('/soul') ||
      lowerPath.includes('send-policy') ||
      lowerPath.includes('send_mode') ||
      lowerPath.includes('autonomy')
    ) {
      gateKind = 'soul_or_send_policy'
    } else if (input.sourceTrustTag === 'third_party_untrusted' && lowerPath.includes('rule')) {
      gateKind = 'third_party_rule_instruction'
    }
  }

  if (gateKind && !input.ownerApproved) {
    core.emitAndRecordEvent({
      runId: input.runId,
      sessionId: input.sessionId ?? null,
      kind: 'write_gate.blocked',
      payload: { gateKind, targetPath: input.targetPath },
      nowMs: now,
    })
    throw new HarnessPolicyError(
      'write_gate_blocked',
      'I6',
      `Hard write gate '${gateKind}' requires explicit owner approval for '${input.targetPath}'`,
    )
  }
}

export function recordReversibleWriteEvent(
  core: HarnessCoreState,
  input: {
    runId: string
    sessionId?: string
    targetPath: string
    content: string
    previousSha256?: string | null
    gateKind?: HardWriteGateKind
    sourceTrustTag?: HarnessTrustTag
    ownerApproved?: boolean
  },
): HarnessEvent {
  checkHardWriteGate(core, input)
  const now = core.nowMs()
  const artifactSha256 = sha256Hex(input.content)
  return core.emitAndRecordEvent({
    runId: input.runId,
    sessionId: input.sessionId ?? null,
    kind: 'workspace.reversible_write',
    payload: {
      targetPath: input.targetPath,
      revertible: true,
      previousSha256: input.previousSha256 ?? null,
      artifactSha256,
    },
    artifactSha256,
    nowMs: now,
  })
}
