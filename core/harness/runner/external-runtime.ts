import { limitNotice, tighterLimit } from '../turn-limits.ts'
import { createAcpMcpMountConfig } from '../../mcp/server.ts'
import { normalizeWorkspacePermission, type RuntimeAdapter, type RuntimeSessionHandle } from '../../runtime/adapter.ts'
import { isAcpAdapterId } from '../../runtime/types.ts'
import { randomUUID } from 'node:crypto'
import { DEFAULT_SESSION_TOKEN_TTL_SECONDS, signSessionToken } from '../../security/session-token.ts'
import type { TurnCheckpoint } from '../store/workspace-checkpoints.ts'
import type { MailboxRouter } from '../mailbox.ts'
import { assertAgentWorkspace } from '../spawner-policy.ts'
import { isChiefSpec } from '../chief-spec.ts'
import { getSessionFinishContract } from '../finish-contract.ts'
import type { AgentSpec, HarnessRun, HarnessSession } from '../schema.ts'
import {
  buildBoundedTranscriptBlock,
  computeExternalTurnCostDelta,
  hashWarmStrings,
  hashWarmText,
  releaseOrParkAcpHandle,
  resolveChiefExternalTools,
  shouldKeepAcpSessionWarm,
  tryAcquireWarmAcpTurn,
  withPriorTurns,
} from '../../runtime/warm-acp-bridge.ts'
import { isWarmCapableAdapter } from '../../runtime/warm-acp-pool.ts'
import { launchRefused } from '../launch-queue.ts'
import type { HarnessCoreState } from '../types.ts'
import { worktreeHead } from '../host-checks.ts'
import { spentTokens } from '../run-controls.ts'
import { recordAgentTurnEvidence, type TurnEvidenceSummary } from './acp-evidence-chain.ts'
import { createAcpPermissionBridge } from './acp-permissions.ts'
import {
  computeExternalAllowedTools, emitTrajectoryLearningSignal, enforcesTokenCap, isClosedSqliteError, recordRunningSessionFailure,
} from './shared.ts'

export async function startExternalAdapterHandle(
  core: HarnessCoreState,
  mailbox: MailboxRouter,
  opts: {
    session: HarnessSession
    run: HarnessRun
    spec: AgentSpec | null
    adapter: RuntimeAdapter
    prompt: string
    systemPrompt: string
    effectiveModel: string
    timeoutMs?: number
    skipCanaryProbe?: boolean
    /** Asked right before the prompt is sent and again once the program is up. */
    refusal: () => 'stopped' | 'held' | null
  },
): Promise<{
  handle: RuntimeSessionHandle
  postStartRun: HarnessRun
  turnBaseSha?: string
  checkpoint?: TurnCheckpoint
  revokeToken: () => void
  warmReused?: boolean
}> {
  const { session, run, spec, adapter, prompt, systemPrompt, effectiveModel } = opts
  assertAgentWorkspace(core, session.cwd)
  if (session.worktreePath) assertAgentWorkspace(core, session.worktreePath)
  const isAcp = isAcpAdapterId(adapter.id)
  const permission = normalizeWorkspacePermission(session.desiredPermission ?? spec?.workspacePermission)
    ?? (session.sandboxTier === 'seatbelt_ro' ? 'read_only' : 'ask')
  const mcpUrl = isAcp ? core.coreMcpServerUrl : undefined
  const chief = Boolean(spec && isChiefSpec(spec))
  // An assistant reads no more than what it was sent out with. The chief may look things up itself.
  const readable = chief ? session.providerCeiling : session.maxSensitivity
  const sessionMaxSens: 'normal' | 'unknown' = readable === 'unknown' ? 'unknown' : 'normal'
  const keepWarm = shouldKeepAcpSessionWarm(isAcp, adapter, session, spec)
  const specTimeoutMs = tighterLimit(spec?.budget?.timeoutMs, opts.timeoutMs)
  const worktreePath = isAcp ? session.worktreePath ?? undefined : undefined
  const permissionBridge = createAcpPermissionBridge(core, mailbox, { session, run })

  // A1: Chief ALWAYS mounts the full Core MCP toolset even when `spec.tools` is `[]`
  // and `workspacePermission === 'read_only'` (decoupling `canDelegate` from repo writes).
  const externalTools = chief
    ? (mcpUrl && core.sessionTokenSecret && spec ? resolveChiefExternalTools(core, session, spec) : [])
    : computeExternalAllowedTools(core, session, spec, isAcp ? permission : undefined)
  // A verifier may have no other tool, and still has to reach Core to hand in its verdict.
  const contract = isAcp ? getSessionFinishContract(core, session.sessionId) : undefined
  const resolvedExternalTools = contract ? [...externalTools, 'finish'] : externalTools
  const allowedToolsHash = hashWarmStrings(resolvedExternalTools)
  const systemPromptHash = hashWarmText(systemPrompt)

  // A2: Reuse warm persistent ACP process for Chief & trust-domain-isolated workers when alive
  // and matching full authority, workspace, instructions, allowed tools, and non-expiring token.
  if (keepWarm) {
    const warm = await tryAcquireWarmAcpTurn({
      core,
      namespace: core.bootEpoch,
      session,
      run,
      adapter,
      worktreePath,
      effectiveModel,
      prompt,
      allowedToolsHash,
      systemPromptHash,
      timeoutMs: specTimeoutMs,
      permission,
      permissionBridge,
      prepareWorkspace: async () => {
        if (!worktreePath) return undefined
        await core.codingExecutor.prepareWorkspace?.(worktreePath, {
          runId: session.runId, sessionId: session.sessionId, owner: run.owner, role: session.role, prompt,
        })
        return worktreeHead(worktreePath)
      },
      beginCheckpoint: () => core.store.workspaceCheckpoints.begin(session.sessionId, worktreePath ?? session.cwd, core.nowMs()),
      completeCheckpoint: (cp) => core.store.workspaceCheckpoints.complete(cp as TurnCheckpoint),
      refusal: opts.refusal,
    })
    if (warm) {
      return {
        handle: warm.handle,
        postStartRun: warm.postStartRun,
        checkpoint: warm.checkpoint as TurnCheckpoint | undefined,
        revokeToken: warm.revokeToken,
        warmReused: true,
        ...(warm.turnBaseSha ? { turnBaseSha: warm.turnBaseSha } : {}),
      }
    }
  }

  // Every steer restarts the turn's time limit, so no limit bounds the token. It lasts a workday and
  // the end of the execution revokes it, on every path the turn can end.
  const tokenTtlSeconds = Math.max(DEFAULT_SESSION_TOKEN_TTL_SECONDS, 12 * 3_600)
  const tokenExpiresAtMs = core.nowMs() + tokenTtlSeconds * 1_000
  const jti = randomUUID()
  const mintedToken = resolvedExternalTools.length > 0 && core.sessionTokenSecret
    ? signSessionToken(
        {
          sessionId: session.sessionId,
          runId: session.runId,
          owner: run.owner,
          maxSensitivity: sessionMaxSens,
          allowedTools: resolvedExternalTools,
          ttlSeconds: tokenTtlSeconds,
          jti,
          ...(spec?.egress?.allowedDomains && spec.egress.allowedDomains.length > 0
            ? { allowedDomains: spec.egress.allowedDomains }
            : {}),
          ...(spec?.egress?.secrets && spec.egress.secrets.length > 0
            ? { egressAllowedSecrets: spec.egress.secrets }
            : {}),
        },
        core.sessionTokenSecret,
      )
    : undefined
  let tokenRevoked = false
  const revokeToken = () => {
    if (!mintedToken || tokenRevoked || core.closed) return
    tokenRevoked = true
    try {
      core.store.revokeSessionToken({ jti, sessionId: session.sessionId, runId: session.runId, ttlSeconds: tokenTtlSeconds })
    } catch (error) {
      if (!isClosedSqliteError(error)) throw error
    }
  }
  // Only a signed HTTP mount can bind tools to the active session and its memory policy.
  const mcpMount =
    mcpUrl && mintedToken
      ? createAcpMcpMountConfig({
          sensitiveEnvPrefixes: core.store.packRegistry?.allSensitiveEnvPatterns(),
          url: mcpUrl,
          token: mintedToken,
          maxSensitivity: sessionMaxSens,
        })
      : undefined
  const envAllowlist: Record<string, string> = {
    ...(mcpMount?.env ?? {}),
    ...(mintedToken ? { MEC_SESSION_TOKEN: mintedToken, MEC_MCP_SESSION_TOKEN: mintedToken } : {}),
  }

  let handle: RuntimeSessionHandle
  let turnBaseSha: string | undefined
  let checkpoint: TurnCheckpoint | undefined
  try {
    if (worktreePath) {
      await core.codingExecutor.prepareWorkspace?.(worktreePath, {
        runId: session.runId, sessionId: session.sessionId, owner: run.owner, role: session.role, prompt,
      })
      turnBaseSha = worktreeHead(worktreePath)
    }
    if (isAcp && permission !== 'read_only' && session.workspaceMode !== 'remote') {
      checkpoint = await core.store.workspaceCheckpoints.begin(session.sessionId, worktreePath ?? session.cwd, core.nowMs())
    }
    const fallbackHistoryPrefix = session.nativeSessionId?.trim() && !prompt.includes('source="conversation_history"')
      ? buildBoundedTranscriptBlock(core, session)
      : undefined
    handle = await adapter.start({
      sessionId: session.sessionId,
      usagePurpose: chief ? 'chief' : 'assistant',
      runId: session.runId,
      cwd: session.cwd,
      ...(session.worktreePath ? { worktreePath: session.worktreePath } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      prompt: withPriorTurns(core, session, prompt, Boolean(chief)),
      ...(fallbackHistoryPrefix ? { fallbackHistoryPrefix } : {}),
      // Core keeps the agent from writing its own settings folder, so its saved session is often gone by the next message.
      fallbackToNewOnLoadFailure: true,
      systemPrompt,
      sandboxTier: session.sandboxTier,
      maxSensitivity: session.maxSensitivity,
      ...(spec?.command ? { command: spec.command } : {}),
      ...(spec?.args && spec.args.length > 0 ? { args: [...spec.args] } : {}),
      ...(isAcp || spec?.workspacePermission ? { workspacePermission: permission } : {}),
      ...(spec?.egress ? { egress: spec.egress } : {}),
      ...(spec?.budget ? { budget: spec.budget } : {}),
      ...(session.nativeSessionId ? { nativeSessionId: session.nativeSessionId } : {}),
      ...(core.egressBrokerSocketPath ? { udsProxySocketPath: core.egressBrokerSocketPath } : {}),
      ...(core.loopbackProxyPort !== undefined ? { loopbackProxyPort: core.loopbackProxyPort } : {}),
      ...(core.caCertPath ? { caCertPath: core.caCertPath } : {}),
      ...(mintedToken ? { egressSessionToken: mintedToken } : {}),
      ...(Object.keys(envAllowlist).length > 0 ? { envAllowlist } : {}),
      ...(mcpMount ? { mcpServers: mcpMount.mcpServers } : {}),
      permissionBridge,
      mayBegin: () => opts.refusal() === null,
      skipCanary: opts.skipCanaryProbe ?? !core.runCanaryProbeOnSpawn,
      ...(specTimeoutMs !== undefined ? { timeoutMs: specTimeoutMs } : {}),
    })
  } catch (error) {
    const refusal = opts.refusal()
    revokeToken()
    if (checkpoint && !core.closed) await core.store.workspaceCheckpoints.complete(checkpoint)
    if (refusal) throw launchRefused(session.sessionId, refusal)
    throw error
  }

  const refusal = opts.refusal()
  if (refusal) {
    revokeToken()
    try {
      await adapter.abort(handle, 'Stopped, paused or interrupted during launch')
    } catch (err) {
      process.stderr.write(`[supamec][external-runtime] Abort on cancelled launch failed: ${err instanceof Error ? err.message : String(err)}\n`)
    }
    try {
      await adapter.dispose(handle)
    } catch (err) {
      process.stderr.write(`[supamec][external-runtime] Dispose on cancelled launch failed: ${err instanceof Error ? err.message : String(err)}\n`)
    }
    if (checkpoint && !core.closed) await core.store.workspaceCheckpoints.complete(checkpoint)
    throw launchRefused(session.sessionId, refusal)
  }
  const postStartRun = core.store.getRun(session.runId)!

  const credentialFingerprint = isWarmCapableAdapter(adapter) ? adapter.credentialFingerprint?.() : undefined
  handle.warmMeta = {
    adapter,
    warmReused: false,
    allowedToolsHash,
    systemPromptHash,
    ...(mintedToken ? { tokenExpiresAtMs } : {}),
    namespace: core.bootEpoch,
    launchedWorkspacePermission: permission,
    launchedSandboxTier: session.sandboxTier,
    launchedMaxSensitivity: session.maxSensitivity,
    launchedCwd: session.cwd,
    launchedWorktreePath: session.worktreePath ?? undefined,
    ...(credentialFingerprint !== undefined ? { credentialFingerprint } : {}),
    processReportedCostUsd: 0,
  }
  return { handle, postStartRun, checkpoint, revokeToken, ...(turnBaseSha ? { turnBaseSha } : {}) }
}

export function attachExternalRuntimeExecution(
  core: HarnessCoreState,
  mailbox: MailboxRouter,
  opts: {
    session: HarnessSession
    run: HarnessRun
    spec: AgentSpec | null
    adapter: RuntimeAdapter
    handle: RuntimeSessionHandle
    postStartRun: HarnessRun
    prompt: string
    effectiveModel: string
    postToBoard: boolean
    onEvent?: (event: unknown) => void | Promise<void>
    nowMs: number
    turnBaseSha?: string
    checkpoint?: TurnCheckpoint
    revokeToken: () => void
    /** Aborted here when the turn ends in any way but finishing. */
    turn: AbortController
  },
): HarnessSession {
  const { session, run, spec, handle, postStartRun, prompt, effectiveModel, postToBoard } = opts
  const adapter = handle.warmMeta?.adapter ?? opts.adapter

  if (postStartRun.state !== 'running') {
    core.store.updateRunState(postStartRun.runId, 'running', { nowMs: core.nowMs() })
    core.emitSseEvent({
      event: 'run.state',
      runId: postStartRun.runId,
      sessionId: null,
      ts: core.nowMs(),
      payload: { state: 'running' },
    })
  }

  core.runtimeHandles.set(session.sessionId, handle)
  // Whether this turn carried on an existing native session (warm reuse, or genuine load/resume).
  const resumedNativeSession = Boolean(handle.warmMeta?.warmReused)
    || (handle.resumedNativeSession !== false
      && Boolean(session.nativeSessionId?.trim())
      && (handle.nativeSessionId ?? session.nativeSessionId) === session.nativeSessionId)
  const isAcp = isAcpAdapterId(adapter.id)
  const running = core.store.updateSession(
    session.sessionId,
    {
      state: 'running',
      hasLiveExec: true,
      abortIntent: null,
      model: effectiveModel || handle.appliedModel || session.model,
      appliedModel: handle.appliedModel ?? (isAcp ? null : effectiveModel || null),
      appliedEvidence: handle.appliedEvidence ?? (handle.appliedModel ? 'acp_session_config' : 'runtime_start'),
      pid: handle.pid ?? null,
      pgid: handle.pgid ?? null,
      nativeSessionId: handle.nativeSessionId ?? session.nativeSessionId,
      blockedReason: null,
    },
    opts.nowMs,
  )!
  core.recordProgress(session.sessionId, 'runtime.started')
  core.emitAndRecordEvent({
    runId: session.runId,
    sessionId: session.sessionId,
    kind: 'runtime.launched',
    taintTags: running.taintTags,
    payload: {
      runtimeId: session.runtimeId,
      model: running.model,
      pid: handle.pid ?? null,
      nativeSessionId: handle.nativeSessionId ?? null,
    },
    nowMs: opts.nowMs,
    canonicalSse: {
      event: 'session.state',
      payload: { state: 'running', model: running.model, hasLiveExec: true },
    },
  })

  const execPromise = (async () => {
    // Chief ASK owns its transcript and strips the recalled history from the question.
    const persistChat = isAcp && !(spec && isChiefSpec(spec))
    const keepWarm = shouldKeepAcpSessionWarm(isAcp, adapter, session, spec)
    let outputText = ''
    let terminalHandled = false
    let finished = false
    let fatalProcessFailure = false
    const extToolsUsed: string[] = []
    const extSteps: string[] = []
    const extFailedByTool = new Map<string, string>()
    const extFailedCallsAndFixes: Array<{ tool?: string; error?: string; fix?: string }> = []
    const toolCallIds: string[] = []
    let contextUsage: { used: number; size: number; costUsd?: number } | null = null
    let lastContextCostUsd: number | undefined
    const heartbeatTimer = setInterval(() => {
      if (core.closed) return
      const elapsedMs = Math.max(0, core.nowMs() - opts.nowMs)
      core.recordProgress(session.sessionId, `heartbeat:${elapsedMs}`)
      if (opts.onEvent) {
        void Promise.resolve().then(() => opts.onEvent!({
          type: 'heartbeat',
          sessionId: session.sessionId,
          runId: session.runId,
          runtimeId: adapter.id,
          ts: new Date(core.nowMs()).toISOString(),
          elapsedMs,
        })).catch(err => {
          process.stderr.write(`[supamec][external-runtime] Heartbeat callback error: ${err instanceof Error ? err.message : String(err)}\n`)
        })
      }
    }, 15_000)
    heartbeatTimer.unref?.()
    const emitExtTrajectory = (outcome: 'success' | 'failed' | 'stopped', summaryText: string, evidence?: TurnEvidenceSummary | null): void => {
      emitTrajectoryLearningSignal(core, {
        session,
        run,
        spec,
        goal: prompt,
        summaryText,
        steps: extSteps,
        toolsUsed: extToolsUsed,
        stepCount: Math.max(extToolsUsed.length, 1),
        failedByTool: extFailedByTool,
        failedCallsAndFixes: extFailedCallsAndFixes,
        outcome,
        ...(evidence ? { verdict: evidence.verdict } : {}),
        ...(evidence?.testCommand && evidence.testExitCode !== null
          ? { hostCheck: { command: evidence.testCommand, exitCode: evidence.testExitCode } } : {}),
      })
    }
    const applyAbortedOutcome = (sess: HarnessSession, reason: string, evNow: number): void => {
      terminalHandled = true
      core.flushDeltaBuffer(session.sessionId)
      const shouldStop = sess.abortIntent === 'kill' || sess.abortIntent === 'stop_run' || sess.state === 'stopped'
      core.store.updateSession(session.sessionId, {
        state: shouldStop ? 'stopped' : 'waiting', hasLiveExec: false, abortIntent: null, pid: null, pgid: null,
        ...(shouldStop ? {} : { blockedReason: null }), summary: reason.slice(0, 400) || sess.summary,
      }, evNow)
      core.emitAndRecordEvent({
        runId: session.runId, sessionId: session.sessionId,
        kind: shouldStop ? 'runtime.aborted' : 'runtime.interrupted', taintTags: sess.taintTags,
        payload: shouldStop ? { reason, abortIntent: sess.abortIntent ?? 'kill' } : { reason, nativeSessionId: sess.nativeSessionId },
        nowMs: evNow,
        canonicalSse: { event: 'session.state', payload: { state: shouldStop ? 'stopped' : 'waiting', reason } },
      })
      emitExtTrajectory('stopped', reason)
    }
    try {
      if (persistChat) core.store.appendTranscriptMessage(session.sessionId, { role: 'user', content: prompt }, opts.nowMs)
      for await (const ev of adapter.events(handle)) {
        const evNow = core.nowMs()
        const current = core.store.getSession(session.sessionId)
        if (!current) break
        if (opts.onEvent) await opts.onEvent(ev)
        if (ev.type === 'started') {
          core.store.updateSession(
            session.sessionId,
            {
              ...(ev.pid !== undefined ? { pid: ev.pid } : {}),
              ...(ev.pgid !== undefined ? { pgid: ev.pgid } : {}),
              ...(ev.nativeSessionId ? { nativeSessionId: ev.nativeSessionId } : {}),
            },
            evNow,
          )
          core.recordProgress(session.sessionId, 'started')
        } else if (ev.type === 'steered' && isAcp) {
          if (persistChat) core.store.appendTranscriptMessage(session.sessionId, { role: 'user', content: ev.message }, evNow)
          outputText = ''
        } else if (ev.type === 'delta') {
          if (ev.channel !== 'reasoning') outputText += ev.text
          core.recordProgress(session.sessionId, `delta:${outputText.length}`)
          core.emitTransientDelta(
            session.runId,
            session.sessionId,
            ev.channel === 'reasoning' ? 'reasoning' : 'text',
            ev.text,
          )
        } else if (ev.type === 'tool_call') {
          extToolsUsed.push(ev.toolName)
          // A title such as "Read src/a.ts" belongs to one run. The kind of step is what repeats.
          const step = ev.kind ?? ev.toolName
          if (extSteps.at(-1) !== step) extSteps.push(step)
          if (ev.callId) toolCallIds.push(ev.callId)
          core.recordProgress(session.sessionId, `tool_call:${ev.toolName}:${ev.callId ?? ''}`)
          core.emitAndRecordEvent({
            runId: session.runId,
            sessionId: session.sessionId,
            kind: 'runtime.tool_call',
            taintTags: current.taintTags,
            payload: {
              toolName: ev.toolName,
              callId: ev.callId ?? null,
              ...(ev.kind ? { toolKind: ev.kind } : {}),
              ...(ev.locations?.length ? { locations: ev.locations } : {}),
              ...(ev.diffs?.length ? { diffPaths: ev.diffs.map((d) => d.path) } : {}),
            },
            nowMs: evNow,
            canonicalSse: {
              event: 'tool.start',
              payload: { toolName: ev.toolName, toolCallId: ev.callId ?? null },
            },
          })
        } else if (ev.type === 'tool_result') {
          if (ev.isError) {
            extFailedByTool.set(
              ev.toolName,
              (ev as { text?: string }).text?.slice(0, 300) || `Tool '${ev.toolName}' failed`,
            )
          } else if (extFailedByTool.has(ev.toolName)) {
            extFailedCallsAndFixes.push({
              tool: ev.toolName,
              error: extFailedByTool.get(ev.toolName)!,
              fix: `Retried ${ev.toolName} successfully`,
            })
            extFailedByTool.delete(ev.toolName)
          }
          core.recordProgress(session.sessionId, `tool_result:${ev.toolName}:${ev.callId ?? ''}`)
          core.emitAndRecordEvent({
            runId: session.runId,
            sessionId: session.sessionId,
            kind: 'runtime.tool_result',
            taintTags: current.taintTags,
            payload: {
              toolName: ev.toolName,
              callId: ev.callId ?? null,
              isError: Boolean(ev.isError),
              ...(ev.kind ? { toolKind: ev.kind } : {}),
              ...(ev.locations?.length ? { locations: ev.locations } : {}),
              ...(ev.diffs?.length ? { diffPaths: ev.diffs.map((d) => d.path) } : {}),
            },
            nowMs: evNow,
            canonicalSse: {
              event: 'tool.end',
              payload: { toolName: ev.toolName, toolCallId: ev.callId ?? null, isError: Boolean(ev.isError) },
            },
          })
        } else if (ev.type === 'plan') {
          core.recordProgress(session.sessionId, `plan:${ev.entries.map((e) => e.status).join(',')}`)
          core.emitAndRecordEvent({
            runId: session.runId,
            sessionId: session.sessionId,
            kind: 'runtime.plan',
            taintTags: current.taintTags,
            payload: { entries: ev.entries },
            nowMs: evNow,
          })
        } else if (ev.type === 'usage') {
          if (ev.costUsd !== undefined) lastContextCostUsd = ev.costUsd
          contextUsage = { used: ev.used, size: ev.size, ...(lastContextCostUsd !== undefined ? { costUsd: lastContextCostUsd } : {}) }
        } else if (ev.type === 'completed') {
          const latestBeforeComplete = core.store.getSession(session.sessionId) ?? current
          if (latestBeforeComplete.state === 'stopped' || latestBeforeComplete.abortIntent) {
            applyAbortedOutcome(latestBeforeComplete, latestBeforeComplete.abortIntent ?? 'aborted', evNow)
            break
          }
          terminalHandled = true
          core.flushDeltaBuffer(session.sessionId)
          const turnEvidence = isAcp
            ? await recordAgentTurnEvidence(core, {
                session: latestBeforeComplete,
                nativeSessionId: ev.nativeSessionId ?? latestBeforeComplete.nativeSessionId ?? null,
                finalText: ev.text?.trim() || outputText.trim(),
                stopReason: ev.stopReason ?? null,
                ...(opts.turnBaseSha ? { baseSha: opts.turnBaseSha } : {}),
                toolCallIds,
                startedAt: opts.nowMs,
              })
            : null
          const extUsage = ev.usage
          const rawTotalTokens =
            typeof ev.usedTokens === 'number' && Number.isFinite(ev.usedTokens)
              ? Math.max(0, Math.floor(ev.usedTokens))
              : typeof extUsage?.totalTokens === 'number' && Number.isFinite(extUsage.totalTokens)
                ? Math.max(0, Math.floor(extUsage.totalTokens))
                : Math.max(0, Math.floor((extUsage?.inputTokens ?? 0) + (extUsage?.outputTokens ?? 0)))
          const overTokens = enforcesTokenCap(spec, core.store.getSessionBudgetSliceSource(session.sessionId), true)
            && latestBeforeComplete.budgetTokens > 0 && spentTokens(latestBeforeComplete) + spentTokens({ usedTokens: rawTotalTokens, cachedInputTokens: extUsage?.cachedInputTokens }) >= latestBeforeComplete.budgetTokens
          const costInfo = computeExternalTurnCostDelta(core, {
            runId: session.runId,
            sessionId: session.sessionId,
            nativeSessionId: ev.nativeSessionId ?? handle.nativeSessionId ?? latestBeforeComplete.nativeSessionId,
            handle,
            resumedNativeSession,
            reportedCostUsd: contextUsage?.costUsd,
            completedCostUsd: extUsage?.costUsd,
          })
          const costDelta = costInfo.costDelta
          const maxCostUsd = spec?.budget?.maxCostUsd
          const overCost = maxCostUsd !== undefined && maxCostUsd > 0
            && (latestBeforeComplete.costUsd ?? 0) + costDelta >= maxCostUsd
          const stop = ev.stopReason === 'max_turn_requests' ? 'max_turns'
            : overTokens ? 'max_tokens' : overCost ? 'budget_exceeded' : ev.stopReason
          const notice = persistChat && stop ? limitNotice(stop, 1, overCost) : ''
          const finalText = [ev.text?.trim() || outputText.trim(), notice].filter(Boolean).join('\n\n')
          const txOutcome = core.store.runInTransaction((): { aborted: true; sess: HarnessSession } | { aborted: false; sess: HarnessSession } => {
            const fresh = core.store.getSession(session.sessionId)
            if (!fresh || fresh.state === 'stopped' || fresh.abortIntent) {
              return { aborted: true, sess: fresh ?? latestBeforeComplete }
            }
            if (persistChat && finalText) {
              core.store.appendTranscriptMessage(session.sessionId, { role: 'assistant', content: finalText }, evNow)
            }
            // ACP can complete a turn without reporting token usage.
            core.store.recordSessionTurnUsage(
              session.sessionId,
              {
                inputTokens: extUsage?.inputTokens ?? 0,
                cachedInputTokens: extUsage?.cachedInputTokens ?? 0,
                outputTokens: extUsage?.outputTokens ?? 0,
                totalTokens: rawTotalTokens,
                turnsDelta: 1,
                ...(costDelta > 0 ? { costUsd: costDelta } : {}),
              },
              evNow,
            )
            const pendingModel = fresh.desiredModel && fresh.desiredModel !== fresh.model ? fresh.desiredModel : fresh.model
            core.store.updateSession(
              session.sessionId,
              {
                state: 'waiting',
                hasLiveExec: false,
                abortIntent: null,
                model: pendingModel,
                ...(ev.nativeSessionId ? { nativeSessionId: ev.nativeSessionId } : {}),
                summary: finalText.slice(0, 600) || fresh.summary,
                blockedReason: null,
              },
              evNow,
            )
            if (fresh.parentSessionId) {
              mailbox.enqueueWakeup({
                targetSessionId: fresh.parentSessionId,
                sourceSessionId: session.sessionId,
                priority: 3,
                kind: 'child_completed',
                payload: {
                  childSessionId: session.sessionId,
                  role: fresh.role,
                  summary: finalText.slice(0, 300),
                  ...(turnEvidence ? { evidence: turnEvidence } : {}),
                },
                dedupeKey: `child_done:${session.sessionId}:${evNow}`,
              })
            }
            return { aborted: false, sess: fresh }
          })
          if (txOutcome.aborted) {
            applyAbortedOutcome(txOutcome.sess, txOutcome.sess.abortIntent ?? 'aborted', evNow)
            break
          }
          finished = true
          const completedSess = txOutcome.sess
          core.emitAndRecordEvent({
            runId: session.runId,
            sessionId: session.sessionId,
            kind: 'runtime.completed',
            taintTags: completedSess.taintTags,
            payload: {
              chars: finalText.length,
              nativeSessionId: ev.nativeSessionId ?? completedSess.nativeSessionId,
              stopReason: ev.stopReason ?? null,
              ...(contextUsage ? { contextUsage } : {}),
              ...(costInfo.reportedNativeCostUsd !== undefined ? { reportedNativeCostUsd: costInfo.reportedNativeCostUsd } : {}),
              ...(turnEvidence ? { evidence: turnEvidence } : {}),
            },
            nowMs: evNow,
            canonicalSse: {
              event: 'session.state',
              payload: { state: 'waiting', hasLiveExec: false },
            },
          })
          if (postToBoard && finalText) {
            mailbox.postBoard({
              runId: session.runId,
              fromSessionId: session.sessionId,
              topic: 'result',
              body: finalText.slice(0, 4_000),
              trustTag: 'agent_dreamed',
            })
          }
          emitExtTrajectory(notice ? 'stopped' : 'success', finalText || completedSess.summary || '', turnEvidence)
          core.store.returnSessionUnusedBudget(session.sessionId, evNow)
          break
        } else if (ev.type === 'aborted') {
          applyAbortedOutcome(current, ev.reason, evNow)
          break
        } else if (ev.type === 'error') {
          if (ev.fatal !== false) {
            terminalHandled = true
            if (ev.code === 'agent_exited' || ev.code === 'spawn_error') fatalProcessFailure = true
            core.flushDeltaBuffer(session.sessionId)
            const notice = persistChat && ev.code === 'timeout' ? limitNotice('timeout', 1) : ''
            const stopText = notice ? [outputText.trim(), notice].filter(Boolean).join('\n\n') : ''
            core.store.runInTransaction(() => {
              if (current.state !== 'stopped') {
                if (stopText) core.store.appendTranscriptMessage(session.sessionId, {
                  role: 'assistant', content: stopText,
                }, evNow)
                core.store.updateSession(
                  session.sessionId,
                  { state: 'blocked', hasLiveExec: false, abortIntent: null, blockedReason: ev.message.slice(0, 400), ...(stopText && { summary: stopText.slice(0, 600) }) },
                  evNow,
                )
              }
              if (current.parentSessionId) {
                mailbox.enqueueWakeup({
                  targetSessionId: current.parentSessionId,
                  sourceSessionId: session.sessionId,
                  priority: 8,
                  kind: 'child_blocked',
                  payload: { childSessionId: session.sessionId, blockedReason: ev.message.slice(0, 300) },
                })
              }
            })
            core.emitAndRecordEvent({
              runId: session.runId,
              sessionId: session.sessionId,
              kind: 'runtime.error',
              taintTags: current.taintTags,
              payload: { message: ev.message, fatal: true },
              nowMs: evNow,
              canonicalSse: {
                event: 'session.state',
                payload: { state: 'blocked', blockedReason: ev.message.slice(0, 400) },
              },
            })
            emitExtTrajectory('failed', ev.message)
            break
          }
        }
      }
      if (!terminalHandled) {
        recordRunningSessionFailure(core, mailbox, session.sessionId, 'runtime_stream_closed_without_result')
      }
    } catch (error) {
      core.flushDeltaBuffer(session.sessionId)
      if (!isClosedSqliteError(error)) {
        const msg = error instanceof Error ? error.message : String(error)
        recordRunningSessionFailure(core, mailbox, session.sessionId, msg)
      }
    } finally {
      if (!finished) opts.turn.abort(new Error('It ended without finishing'))
      clearInterval(heartbeatTimer)
      core.flushDeltaBuffer(session.sessionId)
      core.runtimeHandles.delete(session.sessionId)
      const latestSess = !core.closed
        ? (() => {
            try { return core.store.getSession(session.sessionId) }
            catch (err) { if (!isClosedSqliteError(err)) throw err; return null }
          })()
        : null
      if (!core.closed && latestSess && (latestSess.state === 'stopped' || latestSess.state === 'blocked' || latestSess.state === 'waiting')) {
        try {
          core.store.returnSessionUnusedBudget(session.sessionId, core.nowMs())
        } catch (err) {
          if (!isClosedSqliteError(err)) throw err
        }
      }
      await releaseOrParkAcpHandle({
        namespace: handle.warmMeta?.namespace ?? core.bootEpoch,
        keepWarm,
        closed: core.closed,
        fatalProcessFailure,
        latestSession: latestSess,
        spec,
        run,
        adapter,
        handle,
        effectiveModel,
        allowedToolsHash: handle.warmMeta?.allowedToolsHash ?? '',
        systemPromptHash: handle.warmMeta?.systemPromptHash ?? '',
        ...(handle.warmMeta?.tokenExpiresAtMs !== undefined ? { tokenExpiresAtMs: handle.warmMeta.tokenExpiresAtMs } : {}),
        revokeToken: opts.revokeToken,
        nowMs: core.nowMs(),
      })
      try {
        if (!core.closed && opts.checkpoint) {
          await core.store.workspaceCheckpoints.complete(opts.checkpoint)
          if (!core.closed) {
            const current = core.store.getSession(session.sessionId)
            core.emitSseEvent({
              event: 'session.state', runId: session.runId, sessionId: session.sessionId, ts: core.nowMs(),
              payload: { state: current?.state ?? 'stopped', hasLiveExec: false },
            })
          }
        }
      } finally {
        core.executions.delete(session.sessionId)
      }
      if (!core.closed) {
        try {
          core.maybeTransitionRunToWaiting(session.runId)
        } catch (err) {
          if (!isClosedSqliteError(err)) throw err
        }
      }
    }
  })()

  core.executions.set(session.sessionId, execPromise)
  return running
}
