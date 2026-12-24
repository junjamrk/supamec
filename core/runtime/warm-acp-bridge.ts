import { createHash } from 'node:crypto'
import { wrapUntrustedData } from '../chief/context-assembler.ts'
import {
  canSessionReadTaint,
  sessionSensitivityTags,
  type AgentSpec,
  type HarnessRun,
  type HarnessSession,
} from '../harness/schema.ts'
import { isChiefSpec } from '../harness/chief-spec.ts'
import { grantedSkills, SKILL_READING_TOOLS } from '../harness/skill-access.ts'
import { HarnessPolicyError, type HarnessCoreState } from '../harness/types.ts'
import { createCoreExtendedMcpTools } from '../mcp/server/extended-tools.ts'
import {
  normalizeWorkspacePermission,
  type RuntimeAdapter,
  type RuntimePermissionBridge,
  type RuntimeSessionHandle,
  type WorkspacePermission,
} from './adapter.ts'
import { defaultWarmAcpPool, isWarmCapableAdapter, type WarmCapableRuntimeAdapter } from './warm-acp-pool.ts'

const SKILL_TOOL_NAMES: readonly string[] = Object.freeze(['read_skill', 'read_skill_reference', 'run_skill_script'])

export function hashWarmStrings(values: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify([...values].sort())).digest('hex')
}

export function hashWarmText(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

export function buildBoundedTranscriptBlock(core: HarnessCoreState, session: HarnessSession): string | undefined {
  if (!canSessionReadTaint(session, sessionSensitivityTags(session))) return undefined
  const prior = core.store.loadTranscript(session.sessionId)
    .filter(row => row.role === 'user' || row.role === 'assistant')
    .slice(-20)
    .map(row => ({ role: row.role, content: row.content.slice(0, 4000) }))
  if (prior.length === 0) return undefined
  return wrapUntrustedData(JSON.stringify(prior), {
    nonce: core.store.contextNonce(session.sessionId), source: 'conversation_history',
  }).wrapped
}

export function withPriorTurns(core: HarnessCoreState, session: HarnessSession, prompt: string, ownsHistory: boolean): string {
  if (ownsHistory || session.nativeSessionId?.trim()) return prompt
  const history = buildBoundedTranscriptBlock(core, session)
  return history ? `${history}\n\n${prompt}` : prompt
}

/**
 * The Core tools one chief turn mounts, computed from what is registered now: Core's own tools plus everything
 * packs, the builders and installed apps add. The session's spec, denials and permission then narrow the set.
 */
export function resolveChiefExternalTools(
  core: HarnessCoreState,
  session: HarnessSession,
  spec: AgentSpec,
): string[] {
  if (spec.toolsDeny?.includes('*')) return []
  const candidates = new Set<string>(createCoreExtendedMcpTools().map(tool => tool.name))
  if (core.toolRegistry) {
    for (const tool of core.toolRegistry.list()) {
      // The worker-side harness protocol repeats the chief's own delegation tools.
      if (tool.source === 'harness' && !spec.tools.includes(tool.name)) continue
      candidates.add(tool.name)
    }
  }
  const readable = Boolean(core.skillLoader && grantedSkills(core.store, core.skillLoader, session.sessionId, spec.owner).length)
  return [...core.resolveSessionAllowedTools(session, [...candidates])].filter(name =>
    !SKILL_TOOL_NAMES.includes(name) || Boolean(spec.skills?.length) || (readable && SKILL_READING_TOOLS.includes(name)))
}

export function shouldKeepAcpSessionWarm(
  isAcp: boolean,
  adapter: RuntimeAdapter,
  session: HarnessSession,
  spec: AgentSpec | null,
): boolean {
  if (!isAcp || !isWarmCapableAdapter(adapter)) return false
  if (session.kind === 'chief' || (spec && isChiefSpec(spec))) return true
  return session.role === 'inbox_worker'
}

export function trustDomainKeyForSession(run: HarnessRun, session: HarnessSession): string {
  const tags = [...session.taintTags].sort().join(',')
  return `${run.owner}:${session.kind}:${session.role}:${session.maxSensitivity}:${session.providerCeiling}:${tags}`
}

function extractReportedNativeCost(payload: unknown): number | undefined {
  const p = payload as { reportedNativeCostUsd?: unknown; contextUsage?: { costUsd?: unknown } } | undefined
  const val = p?.reportedNativeCostUsd ?? p?.contextUsage?.costUsd
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : undefined
}

export function computeExternalTurnCostDelta(
  core: HarnessCoreState,
  opts: {
    readonly runId: string
    readonly sessionId: string
    readonly nativeSessionId: string | null | undefined
    readonly handle: RuntimeSessionHandle
    readonly resumedNativeSession: boolean
    readonly reportedCostUsd: number | undefined
    readonly completedCostUsd: number | undefined
  },
): { readonly costDelta: number; readonly reportedNativeCostUsd: number | undefined } {
  const { reportedCostUsd, completedCostUsd, handle, resumedNativeSession } = opts
  const validReported = typeof reportedCostUsd === 'number' && Number.isFinite(reportedCostUsd)
    ? Math.max(0, reportedCostUsd)
    : undefined
  const validCompleted = typeof completedCostUsd === 'number' && Number.isFinite(completedCostUsd)
    ? Math.max(0, completedCostUsd)
    : undefined

  let baseline = 0
  let hadPriorBaseline = false
  if (handle.warmMeta?.warmReused) {
    baseline = handle.warmMeta.processReportedCostUsd ?? 0
    hadPriorBaseline = handle.warmMeta.processReportedCostUsd !== undefined
  } else if (resumedNativeSession && opts.nativeSessionId?.trim()) {
    const natId = opts.nativeSessionId.trim()
    // Fast O(1) path: newest runtime.completed event (ORDER BY seq DESC LIMIT 1) carries forward reportedNativeCostUsd.
    const latest = core.store.latestSessionEvent(opts.runId, opts.sessionId, 'runtime.completed')
    const latestPayload = latest?.payload as { nativeSessionId?: unknown } | undefined
    if (latestPayload?.nativeSessionId === natId) {
      const prev = extractReportedNativeCost(latest?.payload)
      if (prev !== undefined) {
        baseline = prev
        hadPriorBaseline = true
      }
    } else if (latest) {
      // Fallback if session alternated native IDs: paginate forward to the end so we never stall at 500 events.
      let afterSeq = 0
      for (;;) {
        const page = core.store.listEvents(opts.runId, {
          sessionId: opts.sessionId, kind: 'runtime.completed', afterSeq, limit: 500,
        })
        if (page.length === 0) break
        for (const ev of page) {
          const p = ev.payload as { nativeSessionId?: unknown } | undefined
          if (p?.nativeSessionId === natId) {
            const prev = extractReportedNativeCost(ev.payload)
            if (prev !== undefined) {
              baseline = prev
              hadPriorBaseline = true
            }
          }
          afterSeq = ev.seq
        }
        if (page.length < 500) break
      }
    }
  }
  const contextDelta = validReported === undefined
    ? 0
    : (validReported >= baseline ? validReported - baseline : validReported)
  const nextReportedNativeCostUsd = validReported ?? (hadPriorBaseline ? baseline : undefined)
  if (nextReportedNativeCostUsd !== undefined && handle.warmMeta) {
    handle.warmMeta.processReportedCostUsd = nextReportedNativeCostUsd
  }
  return { costDelta: validCompleted ?? contextDelta, reportedNativeCostUsd: nextReportedNativeCostUsd }
}

export async function tryAcquireWarmAcpTurn(opts: {
  readonly core: HarnessCoreState
  readonly namespace: string
  readonly session: HarnessSession
  readonly run: HarnessRun
  readonly adapter: RuntimeAdapter
  readonly worktreePath?: string
  readonly effectiveModel: string
  readonly prompt: string
  readonly allowedToolsHash: string
  readonly systemPromptHash: string
  readonly timeoutMs?: number
  readonly permission: WorkspacePermission
  readonly permissionBridge: RuntimePermissionBridge
  readonly prepareWorkspace: () => Promise<string | undefined>
  readonly beginCheckpoint: () => Promise<unknown>
  readonly completeCheckpoint: (cp: unknown) => Promise<void>
}): Promise<{
  handle: RuntimeSessionHandle
  postStartRun: HarnessRun
  revokeToken: () => void
  turnBaseSha?: string
  checkpoint?: unknown
  warmReused: true
} | null> {
  const credentialFingerprint = isWarmCapableAdapter(opts.adapter)
    ? opts.adapter.credentialFingerprint?.()
    : undefined
  const warm = await defaultWarmAcpPool.acquire(opts.session.sessionId, {
    namespace: opts.namespace,
    owner: opts.run.owner,
    runtimeId: opts.adapter.id,
    cwd: opts.session.cwd,
    worktreePath: opts.worktreePath,
    model: opts.effectiveModel || undefined,
    trustDomainId: trustDomainKeyForSession(opts.run, opts.session),
    workspacePermission: opts.permission,
    sandboxTier: opts.session.sandboxTier,
    maxSensitivity: opts.session.maxSensitivity,
    allowedToolsHash: opts.allowedToolsHash,
    systemPromptHash: opts.systemPromptHash,
    ...(credentialFingerprint !== undefined ? { credentialFingerprint } : {}),
  })
  if (!warm) return null
  let turnBaseSha: string | undefined
  let checkpoint: unknown
  try {
    turnBaseSha = await opts.prepareWorkspace()
    if (opts.permission !== 'read_only' && opts.session.workspaceMode !== 'remote') {
      checkpoint = await opts.beginCheckpoint()
    }
    await warm.adapter.continueTurn(warm.handle, {
      prompt: opts.prompt,
      timeoutMs: opts.timeoutMs,
      permissionBridge: opts.permissionBridge,
    })
  } catch (err) {
    process.stderr.write(
      `[supamec][warm-acp-bridge] Warm turn reuse failed for ${opts.session.sessionId}, falling back to cold start: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    warm.revokeToken()
    await warm.adapter.dispose(warm.handle).catch(disposeErr => {
      process.stderr.write(
        `[supamec][warm-acp-bridge] Dispose after warm reuse failure (${opts.session.sessionId}): ${disposeErr instanceof Error ? disposeErr.message : String(disposeErr)}\n`,
      )
    })
    if (checkpoint) await opts.completeCheckpoint(checkpoint)
    return null
  }
  opts.core.launchingSessions.delete(opts.session.sessionId)
  const postStartRun = opts.core.store.getRun(opts.session.runId)
  const postStartSession = opts.core.store.getSession(opts.session.sessionId)
  if (
    postStartRun && postStartRun.state !== 'stopped' && !postStartRun.outboxFrozen
    && postStartSession && postStartSession.state !== 'stopped'
  ) {
    const prevMeta = warm.handle.warmMeta
    warm.handle.warmMeta = {
      adapter: warm.adapter,
      warmReused: true,
      allowedToolsHash: opts.allowedToolsHash,
      systemPromptHash: opts.systemPromptHash,
      ...(warm.tokenExpiresAtMs !== undefined ? { tokenExpiresAtMs: warm.tokenExpiresAtMs } : {}),
      namespace: opts.namespace,
      launchedWorkspacePermission: prevMeta?.launchedWorkspacePermission ?? opts.permission,
      launchedSandboxTier: prevMeta?.launchedSandboxTier ?? opts.session.sandboxTier,
      launchedMaxSensitivity: prevMeta?.launchedMaxSensitivity ?? opts.session.maxSensitivity,
      launchedCwd: prevMeta?.launchedCwd ?? opts.session.cwd,
      launchedWorktreePath: prevMeta?.launchedWorktreePath ?? opts.worktreePath,
      ...(credentialFingerprint !== undefined ? { credentialFingerprint } : {}),
      processReportedCostUsd: prevMeta?.processReportedCostUsd ?? 0,
    }
    return {
      handle: warm.handle,
      postStartRun,
      revokeToken: warm.revokeToken,
      checkpoint,
      warmReused: true,
      ...(turnBaseSha ? { turnBaseSha } : {}),
    }
  }
  warm.revokeToken()
  await warm.adapter.abort(warm.handle, 'Session or run stopped during warm turn').catch(err => {
    process.stderr.write(`[supamec][warm-acp-bridge] Abort stopped warm session failed: ${err instanceof Error ? err.message : String(err)}\n`)
  })
  await warm.adapter.dispose(warm.handle).catch(err => {
    process.stderr.write(`[supamec][warm-acp-bridge] Dispose stopped warm session failed: ${err instanceof Error ? err.message : String(err)}\n`)
  })
  if (checkpoint) await opts.completeCheckpoint(checkpoint)
  throw new HarnessPolicyError(
    'invalid_state',
    'I5',
    `Cannot launch session '${opts.session.sessionId}': session or run was stopped during startup`,
  )
}

export async function releaseOrParkAcpHandle(opts: {
  readonly namespace: string
  readonly keepWarm: boolean
  readonly closed: boolean
  readonly fatalProcessFailure: boolean
  readonly latestSession: HarnessSession | null
  readonly spec: AgentSpec | null
  readonly run: HarnessRun
  readonly adapter: RuntimeAdapter
  readonly handle: RuntimeSessionHandle
  readonly effectiveModel: string
  readonly allowedToolsHash: string
  readonly systemPromptHash: string
  readonly tokenExpiresAtMs?: number
  readonly revokeToken: () => void
  readonly nowMs: number
}): Promise<boolean> {
  const latest = opts.latestSession
  const currentPermission = latest
    ? (normalizeWorkspacePermission(latest.desiredPermission ?? opts.spec?.workspacePermission)
      ?? (latest.sandboxTier === 'seatbelt_ro' ? 'read_only' : 'ask'))
    : 'read_only'
  const launchedPermission = opts.handle.warmMeta?.launchedWorkspacePermission ?? currentPermission
  const launchedSandboxTier = opts.handle.warmMeta?.launchedSandboxTier ?? latest?.sandboxTier ?? 'seatbelt_ro'
  const launchedMaxSensitivity = opts.handle.warmMeta?.launchedMaxSensitivity ?? latest?.maxSensitivity ?? 'normal'
  const launchedCwd = opts.handle.warmMeta?.launchedCwd ?? latest?.cwd
  const launchedWorktreePath = opts.handle.warmMeta?.launchedWorktreePath ?? opts.handle.worktreePath
  const latestWorktreePath = latest?.worktreePath ?? undefined
  const credentialFingerprint = isWarmCapableAdapter(opts.adapter)
    ? opts.adapter.credentialFingerprint?.()
    : undefined
  const launchedCredentialFingerprint = opts.handle.warmMeta?.credentialFingerprint
  // Refuse to park if session security posture, sensitivity, worktree, or credentials drifted from the launched process.
  const postureMatches = Boolean(
    latest
    && currentPermission === launchedPermission
    && latest.sandboxTier === launchedSandboxTier
    && latest.maxSensitivity === launchedMaxSensitivity
    && latest.cwd === launchedCwd
    && latestWorktreePath === launchedWorktreePath
    && (launchedCredentialFingerprint === undefined || credentialFingerprint === launchedCredentialFingerprint),
  )

  const canPark =
    opts.keepWarm
    && !opts.closed
    && !opts.fatalProcessFailure
    && postureMatches
    && Boolean(latest)
    && latest!.state !== 'stopped'
    && !latest!.abortIntent
    && isWarmCapableAdapter(opts.adapter)
    && opts.adapter.isSessionWarm(opts.handle.sessionId)

  const parked = canPark && defaultWarmAcpPool.park({
    namespace: opts.namespace,
    sessionId: latest!.sessionId,
    owner: opts.run.owner,
    role: latest!.role,
    trustDomainId: trustDomainKeyForSession(opts.run, latest!),
    runtimeId: opts.adapter.id,
    cwd: launchedCwd ?? latest!.cwd,
    ...(launchedWorktreePath ? { worktreePath: launchedWorktreePath } : {}),
    model: opts.handle.appliedModel || opts.effectiveModel || '',
    workspacePermission: launchedPermission,
    sandboxTier: launchedSandboxTier,
    maxSensitivity: launchedMaxSensitivity,
    allowedToolsHash: opts.allowedToolsHash,
    systemPromptHash: opts.systemPromptHash,
    ...(credentialFingerprint !== undefined ? { credentialFingerprint } : {}),
    ...(opts.tokenExpiresAtMs !== undefined ? { tokenExpiresAtMs: opts.tokenExpiresAtMs } : {}),
    adapter: opts.adapter,
    handle: opts.handle,
    revokeToken: opts.revokeToken,
    lastTurnAtMs: opts.nowMs,
  })
  if (parked) return true

  opts.revokeToken()
  try {
    await opts.adapter.dispose(opts.handle)
  } catch (err) {
    process.stderr.write(
      `[supamec][warm-acp-bridge] Dispose failed for ${opts.handle.sessionId}: ${err instanceof Error ? err.message : String(err)}\n`,
    )
  }
  return false
}
