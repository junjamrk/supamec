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
import { canSessionReadTaint, sessionSensitivityTags, type AgentSpec, type HarnessRun, type HarnessSession } from '../schema.ts'
import { wrapUntrustedData } from '../../chief/context-assembler.ts'
import { HarnessPolicyError, type HarnessCoreState } from '../types.ts'
import { worktreeHead } from '../coding-evidence.ts'
import { recordAgentTurnEvidence } from './acp-evidence-chain.ts'
import { createAcpPermissionBridge } from './acp-permissions.ts'
import {
  computeExternalAllowedTools, emitTrajectoryLearningSignal, enforcesTokenCap, isClosedSqliteError, recordRunningSessionFailure,
} from './shared.ts'

/**
 * 不保存原生会话的程序，续问时只能由产品把本机存着的前几轮带上。口径与 chief/acp-turn.ts 一致：
 * 最近 20 轮、每轮 4000 字，整段当作不可信数据，本会话读不到的敏感内容一概不带。
 * 幕僚自己挑好历史再调用，这里不能再补一份：主对话会重复一遍，主对话之外还会把
 * 同一条会话里别的代理或旧配置留下的记录一起带出去。
 */
function withPriorTurns(core: HarnessCoreState, session: HarnessSession, prompt: string, ownsHistory: boolean): string {
  if (ownsHistory || session.nativeSessionId?.trim()) return prompt
  if (!canSessionReadTaint(session, sessionSensitivityTags(session))) return prompt
  const prior = core.store.loadTranscript(session.sessionId)
    .filter(row => row.role === 'user' || row.role === 'assistant')
    .slice(-20)
    .map(row => ({ role: row.role, content: row.content.slice(0, 4000) }))
  if (prior.length === 0) return prompt
  const history = wrapUntrustedData(JSON.stringify(prior), {
    nonce: core.store.contextNonce(session.sessionId), source: 'conversation_history',
  }).wrapped
  return `${history}\n\n${prompt}`
}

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
  },
): Promise<{ handle: RuntimeSessionHandle; postStartRun: HarnessRun; turnBaseSha?: string; checkpoint?: TurnCheckpoint; revokeToken: () => void }> {
  const { session, run, spec, adapter, prompt, systemPrompt, effectiveModel } = opts
  assertAgentWorkspace(core, session.cwd)
  if (session.worktreePath) assertAgentWorkspace(core, session.worktreePath)
  core.launchingSessions.add(session.sessionId)
  const sessionMaxSens: 'normal' | 'unknown' = session.maxSensitivity === 'unknown' ? 'unknown' : 'normal'
  const isAcp = isAcpAdapterId(adapter.id)
  const permission = normalizeWorkspacePermission(session.desiredPermission ?? spec?.workspacePermission)
    ?? (session.sandboxTier === 'seatbelt_ro' ? 'read_only' : 'ask')
  const mcpUrl = isAcp ? core.coreMcpServerUrl : undefined
  const chief = spec && isChiefSpec(spec)
  const exposeTools = !chief || Boolean(spec.tools.length && core.toolRegistry && mcpUrl && core.sessionTokenSecret)
  const allowed = exposeTools ? computeExternalAllowedTools(core, session, spec, isAcp ? permission : undefined) : []
  const resolvedExternalTools = chief
    ? allowed.filter(name => !['read_skill', 'read_skill_reference', 'run_skill_script'].includes(name))
    : allowed
  const specTimeoutMs = tighterLimit(spec?.budget?.timeoutMs, opts.timeoutMs)
  // Every steer restarts the turn's time limit, so no limit bounds the token. It lasts a workday and
  // the end of the execution revokes it, on every path the turn can end.
  const tokenTtlSeconds = Math.max(DEFAULT_SESSION_TOKEN_TTL_SECONDS, 12 * 3_600)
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
  const revokeToken = () => {
    if (!mintedToken || core.closed) return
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
          transport: 'streamable-http',
          url: mcpUrl,
          token: mintedToken,
          maxSensitivity: sessionMaxSens,
          owner: run.owner,
        })
      : undefined
  const envAllowlist: Record<string, string> = {
    ...(mcpMount?.env ?? {}),
    ...(mintedToken ? { MEC_SESSION_TOKEN: mintedToken, MEC_MCP_SESSION_TOKEN: mintedToken } : {}),
  }

  const worktreePath = isAcp ? session.worktreePath ?? undefined : undefined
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
    handle = await adapter.start({
      sessionId: session.sessionId,
      usagePurpose: chief ? 'chief' : 'assistant',
      runId: session.runId,
      cwd: session.cwd,
      ...(session.worktreePath ? { worktreePath: session.worktreePath } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      prompt: withPriorTurns(core, session, prompt, Boolean(chief)),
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
      permissionBridge: createAcpPermissionBridge(core, mailbox, { session, run }),
      skipCanary: opts.skipCanaryProbe ?? !core.runCanaryProbeOnSpawn,
      ...(specTimeoutMs !== undefined ? { timeoutMs: specTimeoutMs } : {}),
    })
  } catch (error) {
    revokeToken()
    if (checkpoint) await core.store.workspaceCheckpoints.complete(checkpoint)
    throw error
  } finally {
    core.launchingSessions.delete(session.sessionId)
  }

  const postStartRun = core.store.getRun(session.runId)
  const postStartSession = core.store.getSession(session.sessionId)
  if (
    !postStartRun ||
    postStartRun.state === 'stopped' ||
    postStartRun.outboxFrozen ||
    !postStartSession ||
    postStartSession.state === 'stopped'
  ) {
    revokeToken()
    try {
      await adapter.abort(handle, 'Session or run stopped during launch')
    } catch {
      // best-effort abort
    }
    try {
      await adapter.dispose(handle)
    } catch {
      // best-effort dispose
    }
    if (checkpoint) await core.store.workspaceCheckpoints.complete(checkpoint)
    throw new HarnessPolicyError(
      'invalid_state',
      'I5',
      `Cannot launch session '${session.sessionId}': session or run was stopped during startup`,
    )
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
  },
): HarnessSession {
  const { session, run, spec, adapter, handle, postStartRun, prompt, effectiveModel, postToBoard } = opts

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
  // Whether this turn carried on the program's own session. A program that cannot resume opens a new one.
  const resumedNativeSession = Boolean(session.nativeSessionId?.trim())
    && (handle.nativeSessionId ?? session.nativeSessionId) === session.nativeSessionId
  const isAcp = isAcpAdapterId(adapter.id)
  const running = core.store.updateSession(
    session.sessionId,
    {
      state: 'running',
      hasLiveExec: true,
      abortIntent: null,
      model: effectiveModel || handle.appliedModel || session.model,
      appliedModel: handle.appliedModel ?? (isAcp ? null : effectiveModel || null),
      appliedEvidence: handle.appliedModel ? 'acp_session_config' : handle.appliedEvidence ?? 'runtime_start',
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
    let outputText = ''
    let terminalHandled = false
    const extToolsUsed: string[] = []
    const extSteps: string[] = []
    const extFailedByTool = new Map<string, string>()
    const extFailedCallsAndFixes: Array<{ tool?: string; error?: string; fix?: string }> = []
    const toolCallIds: string[] = []
    let contextUsage: { used: number; size: number; costUsd?: number } | null = null
    const emitExtTrajectory = (outcome: 'success' | 'failed' | 'stopped', summaryText: string, evidence?: { verdict: string, evidenceIds?: readonly string[] } | null): void => {
      emitTrajectoryLearningSignal(core, {
        session,
        run,
        spec,
        goal: prompt,
        summaryText,
        steps: extSteps,
        toolsUsed: extToolsUsed,
        stepCount: Math.max(extSteps.length, 1),
        failedByTool: extFailedByTool,
        failedCallsAndFixes: extFailedCallsAndFixes,
        outcome,
        ...(evidence ? { verdict: evidence.verdict } : {}),
      })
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
          extSteps.push(ev.toolName)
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
          contextUsage = { used: ev.used, size: ev.size, ...(ev.costUsd !== undefined ? { costUsd: ev.costUsd } : {}) }
        } else if (ev.type === 'completed') {
          terminalHandled = true
          core.flushDeltaBuffer(session.sessionId)
          const turnEvidence = isAcp
            ? await recordAgentTurnEvidence(core, {
                session: current,
                nativeSessionId: ev.nativeSessionId ?? current.nativeSessionId ?? null,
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
            && current.budgetTokens > 0 && current.usedTokens + rawTotalTokens >= current.budgetTokens
          // A usage_update reports the cost of the native session. A program that resumes one reports
          // the total so far, so only its growth belongs to this turn; one that opens a new session
          // every turn reports this turn alone, and a count that fell back is a fresh one too.
          const reportedCostUsd = contextUsage?.costUsd
          const priorCostUsd = current.costUsd ?? 0
          const costDelta = typeof reportedCostUsd !== 'number' || !Number.isFinite(reportedCostUsd)
            ? 0
            : resumedNativeSession && reportedCostUsd >= priorCostUsd
              ? reportedCostUsd - priorCostUsd
              : Math.max(0, reportedCostUsd)
          const maxCostUsd = spec?.budget?.maxCostUsd
          const overCost = maxCostUsd !== undefined && maxCostUsd > 0
            && (current.costUsd ?? 0) + costDelta >= maxCostUsd
          const stop = ev.stopReason === 'max_turn_requests' ? 'max_turns'
            : overTokens ? 'max_tokens' : overCost ? 'budget_exceeded' : ev.stopReason
          const notice = persistChat && stop ? limitNotice(stop, 1, overCost) : ''
          const finalText = [ev.text?.trim() || outputText.trim(), notice].filter(Boolean).join('\n\n')
          core.store.runInTransaction(() => {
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
            if (current.state !== 'stopped') {
              const pendingModel =
                current.desiredModel && current.desiredModel !== current.model
                  ? current.desiredModel
                  : current.model
              core.store.updateSession(
                session.sessionId,
                {
                  state: 'waiting',
                  hasLiveExec: false,
                  abortIntent: null,
                  model: pendingModel,
                  ...(ev.nativeSessionId ? { nativeSessionId: ev.nativeSessionId } : {}),
                  summary: finalText.slice(0, 600) || current.summary,
                  blockedReason: null,
                },
                evNow,
              )
            }
            if (current.parentSessionId && current.state !== 'stopped') {
              mailbox.enqueueWakeup({
                targetSessionId: current.parentSessionId,
                sourceSessionId: session.sessionId,
                priority: 3,
                kind: 'child_completed',
                payload: {
                  childSessionId: session.sessionId,
                  role: current.role,
                  summary: finalText.slice(0, 300),
                  ...(turnEvidence ? { evidence: turnEvidence } : {}),
                },
                dedupeKey: `child_done:${session.sessionId}:${evNow}`,
              })
            }
          })
          core.emitAndRecordEvent({
            runId: session.runId,
            sessionId: session.sessionId,
            kind: 'runtime.completed',
            taintTags: current.taintTags,
            payload: {
              chars: finalText.length,
              nativeSessionId: ev.nativeSessionId ?? current.nativeSessionId,
              stopReason: ev.stopReason ?? null,
              ...(contextUsage ? { contextUsage } : {}),
              ...(turnEvidence ? { evidence: turnEvidence } : {}),
            },
            nowMs: evNow,
            canonicalSse: {
              event: 'session.state',
              payload: { state: current.state === 'stopped' ? 'stopped' : 'waiting', hasLiveExec: false },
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
          emitExtTrajectory(notice ? 'stopped' : 'success', finalText || current.summary || '', turnEvidence)
          core.store.returnSessionUnusedBudget(session.sessionId, evNow)
          break
        } else if (ev.type === 'aborted') {
          terminalHandled = true
          core.flushDeltaBuffer(session.sessionId)
          const shouldStop =
            current.abortIntent === 'kill' ||
            current.abortIntent === 'stop_run' ||
            current.state === 'stopped'
          if (shouldStop) {
            core.store.updateSession(
              session.sessionId,
              {
                state: 'stopped',
                hasLiveExec: false,
                abortIntent: null,
                pid: null,
                pgid: null,
                summary: ev.reason.slice(0, 400),
              },
              evNow,
            )
            core.emitAndRecordEvent({
              runId: session.runId,
              sessionId: session.sessionId,
              kind: 'runtime.aborted',
              taintTags: current.taintTags,
              payload: { reason: ev.reason, abortIntent: current.abortIntent ?? 'kill' },
              nowMs: evNow,
              canonicalSse: {
                event: 'session.state',
                payload: { state: 'stopped', reason: ev.reason },
              },
            })
          } else {
            core.store.updateSession(
              session.sessionId,
              {
                state: 'waiting',
                hasLiveExec: false,
                abortIntent: null,
                pid: null,
                pgid: null,
                blockedReason: null,
                summary: ev.reason.slice(0, 400) || current.summary,
              },
              evNow,
            )
            core.emitAndRecordEvent({
              runId: session.runId,
              sessionId: session.sessionId,
              kind: 'runtime.interrupted',
              taintTags: current.taintTags,
              payload: { reason: ev.reason, nativeSessionId: current.nativeSessionId },
              nowMs: evNow,
              canonicalSse: {
                event: 'session.state',
                payload: { state: 'waiting', reason: ev.reason },
              },
            })
          }
          emitExtTrajectory('stopped', ev.reason)
          break
        } else if (ev.type === 'error') {
          if (ev.fatal !== false) {
            terminalHandled = true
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
      opts.revokeToken()
      core.flushDeltaBuffer(session.sessionId)
      core.runtimeHandles.delete(session.sessionId)
      if (!core.closed) {
        try {
          const latestSess = core.store.getSession(session.sessionId)
          if (latestSess && (latestSess.state === 'stopped' || latestSess.state === 'blocked' || latestSess.state === 'waiting')) {
            core.store.returnSessionUnusedBudget(session.sessionId, core.nowMs())
          }
        } catch (err) {
          if (!isClosedSqliteError(err)) throw err
        }
      }
      try {
        await adapter.dispose(handle)
      } catch {
        // best-effort cleanup
      }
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
