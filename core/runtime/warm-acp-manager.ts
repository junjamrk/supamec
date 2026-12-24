import { randomUUID } from 'node:crypto'
import { wrapUntrustedData } from '../chief/context-assembler.ts'
import { tighterLimit } from '../harness/turn-limits.ts'
import type {
  DecoupledAgentAuthority,
  DualNativeExecutionLane,
  FixedTurnContextEnvelope,
  TrustDomain,
  TypedDecisionResult,
  TypedDecisionSpec,
  WarmAgentSessionDescriptor,
  WarmAgentSessionPort,
  WarmAgentStreamEvent,
  WarmAgentTurnResult,
  WarmSessionRole,
} from '../contracts/plan-to-nine.ts'
import type { ModelRouter } from '../model/router.ts'
import type {
  RuntimeAdapter,
  RuntimePermissionBridge,
  RuntimeRegistry,
  RuntimeSessionHandle,
  RuntimeStartInput,
} from './adapter.ts'
import { hashWarmStrings, hashWarmText } from './warm-acp-bridge.ts'
import {
  assertModelRouterLocalOnly,
  extractVerifiedToolEvidenceRefs,
  formatFixedContextEnvelope,
  resolveEffectiveSensitivity,
  resolveWarmLaunchAuthority,
  runStructuredRubricDecision,
} from './warm-acp-decisions.ts'
import { isWarmCapableAdapter, WarmAcpSessionPool } from './warm-acp-pool.ts'

interface ManagedWarmRecord {
  descriptor: WarmAgentSessionDescriptor
  trustDomain: TrustDomain
  mountCoreMcpTools: boolean
  cwd: string
  systemPrompt?: string
  allowedTools?: readonly string[]
  mcpServers?: readonly unknown[]
  permissionBridge?: RuntimePermissionBridge
  history: Array<{ role: 'user' | 'assistant'; content: string }>
  historyNonce: string
  nativeSessionReportedCostUsd: Map<string, number>
  recycled: boolean
  activeWireAbort?: AbortController
  activeHandle?: {
    leaseId: string
    adapter: RuntimeAdapter
    handle: RuntimeSessionHandle
    revokeToken: () => void
  }
  turnQueue: Promise<void>
}

const DEFAULT_WARM_TOKEN_TTL_MS = 12 * 3_600 * 1_000

function diag(message: string): void {
  process.stderr.write(`[supamec][warm-acp-manager] ${message}\n`)
}

export interface WarmAgentSessionManagerOptions {
  readonly pool?: WarmAcpSessionPool
  readonly runtimeRegistry: RuntimeRegistry
  readonly modelRouter?: ModelRouter
  readonly defaultCwd: string
  readonly heartbeatIntervalMs?: number
  readonly nowMs?: () => number
  readonly buildStartInput?: (record: ManagedWarmRecord, prompt: string) => Partial<RuntimeStartInput> & {
    readonly allowedTools?: readonly string[]
    readonly tokenExpiresAtMs?: number
  }
}

/**
 * Stage-0 `WarmAgentSessionPort` implementation unifying warm ACP CLI processes
 * (`warm_acp_cli`) and fast prefix-cached wire RPC (`fast_cached_wire_rpc`) with
 * trust-domain & posture isolation, serialized turns, lease-scoped cancellation/recycle,
 * bounded eviction history replay, and host-verified evidence grounding.
 */
export class WarmAgentSessionManager implements WarmAgentSessionPort {
  private readonly pool: WarmAcpSessionPool
  private readonly runtimeRegistry: RuntimeRegistry
  private readonly modelRouter?: ModelRouter
  private readonly defaultCwd: string
  private readonly heartbeatIntervalMs: number
  private readonly nowMs: () => number
  private readonly buildStartInput?: WarmAgentSessionManagerOptions['buildStartInput']
  private readonly records = new Map<string, ManagedWarmRecord>()
  private readonly keyToWarmId = new Map<string, string>()

  constructor(options: WarmAgentSessionManagerOptions) {
    this.pool = options.pool ?? new WarmAcpSessionPool({ nowMs: options.nowMs })
    this.runtimeRegistry = options.runtimeRegistry
    this.modelRouter = options.modelRouter
    this.defaultCwd = options.defaultCwd
    this.heartbeatIntervalMs = Math.max(500, Math.floor(options.heartbeatIntervalMs ?? 15_000))
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.buildStartInput = options.buildStartInput
  }

  private slotKey(
    owner: string,
    role: WarmSessionRole,
    trustDomain: TrustDomain,
    lane: DualNativeExecutionLane,
    runtimeId: string,
    worktreePath: string | undefined,
    authority: DecoupledAgentAuthority,
    mountCoreMcpTools: boolean,
  ): string {
    return [
      owner,
      role,
      trustDomain.domainId,
      String(trustDomain.trusted),
      String(trustDomain.localOnly),
      trustDomain.sensitivity,
      lane,
      runtimeId,
      worktreePath ?? '',
      authority.sandboxTier,
      authority.workspacePermission,
      authority.maxSensitivity,
      String(authority.canDelegate),
      authority.maxDelegatedWorkspacePermission,
      String(mountCoreMcpTools),
    ].join('\0')
  }

  async ensureWarmSession(input: {
    readonly owner: string
    readonly role: WarmSessionRole
    readonly lane: DualNativeExecutionLane
    readonly runtimeId?: string
    readonly trustDomain?: TrustDomain
    readonly authority: DecoupledAgentAuthority
    readonly worktreePath?: string
    readonly mountCoreMcpTools?: boolean
  }): Promise<WarmAgentSessionDescriptor> {
    const trustDomain: TrustDomain = input.trustDomain ?? {
      domainId: input.role === 'chief' ? `owner:${input.owner}:chief` : `role:${input.owner}:${input.role}`,
      trusted: input.role === 'chief',
      localOnly: input.authority.maxSensitivity === 'l4',
      sensitivity: input.authority.maxSensitivity,
    }
    const runtimeId = input.runtimeId ?? (input.lane === 'warm_acp_cli' ? 'acp:pi' : 'wire:direct')
    const mountCoreMcpTools = Boolean(input.mountCoreMcpTools)
    const key = this.slotKey(
      input.owner, input.role, trustDomain, input.lane, runtimeId,
      input.worktreePath, input.authority, mountCoreMcpTools,
    )
    const existingId = this.keyToWarmId.get(key)
    if (existingId) {
      const existing = this.records.get(existingId)
      if (existing && !existing.recycled && existing.descriptor.state !== 'terminated') {
        return existing.descriptor
      }
    }
    const warmSessionId = `warm_${input.role}_${randomUUID().slice(0, 12)}`
    const descriptor: WarmAgentSessionDescriptor = {
      warmSessionId,
      owner: input.owner,
      role: input.role,
      lane: input.lane,
      runtimeId,
      nativeSessionId: null,
      trustDomainId: trustDomain.domainId,
      state: 'warm_idle',
      authority: input.authority,
      ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
      createdAtMs: this.nowMs(),
      lastTurnAtMs: null,
    }
    this.records.set(warmSessionId, {
      descriptor,
      trustDomain,
      mountCoreMcpTools,
      cwd: input.worktreePath ?? this.defaultCwd,
      history: [],
      historyNonce: randomUUID().slice(0, 12),
      nativeSessionReportedCostUsd: new Map(),
      recycled: false,
      turnQueue: Promise.resolve(),
    })
    this.keyToWarmId.set(key, warmSessionId)
    return descriptor
  }

  async executeTurn(input: {
    readonly warmSessionId: string
    readonly prompt: string
    readonly fixedContext?: FixedTurnContextEnvelope
    readonly enforceSelfCheckAndEvidence?: boolean
    readonly onStreamEvent?: (event: WarmAgentStreamEvent) => void | Promise<void>
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
  }): Promise<WarmAgentTurnResult> {
    const record = this.records.get(input.warmSessionId)
    if (!record || record.recycled || record.descriptor.state === 'terminated') {
      throw new Error(`Warm session not found: ${input.warmSessionId}`)
    }
    const prev = record.turnQueue
    let releaseQueue!: () => void
    record.turnQueue = new Promise<void>(resolve => { releaseQueue = resolve })
    await prev
    try {
      if (record.recycled) {
        throw new Error(`Warm session recycled before turn started: ${input.warmSessionId}`)
      }
      if (input.signal?.aborted) {
        return {
          warmSessionId: input.warmSessionId,
          text: '',
          stopReason: 'aborted',
          threadPreserved: true,
          verifiedEvidenceRefs: [],
          usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 },
          errorMessage: 'Turn aborted before start',
        }
      }
      const selfCheckBanner = input.enforceSelfCheckAndEvidence
        ? 'Self-check requirement: invoke host tools to ground every claim in verified tool evidence references before concluding.'
        : ''
      const fullPrompt = [
        selfCheckBanner,
        input.fixedContext ? formatFixedContextEnvelope(input.fixedContext) : '',
        input.prompt,
      ].filter(Boolean).join('\n\n')
      const startedAt = this.nowMs()
      record.descriptor = { ...record.descriptor, state: 'busy' }

      const heartbeat = setInterval(() => {
        if (record.recycled || input.signal?.aborted) {
          clearInterval(heartbeat)
          return
        }
        if (!input.onStreamEvent) return
        void Promise.resolve()
          .then(() => input.onStreamEvent!({
            type: 'heartbeat',
            warmSessionId: input.warmSessionId,
            elapsedMs: Math.max(0, this.nowMs() - startedAt),
          }))
          .catch(err => diag(`heartbeat callback error (${input.warmSessionId}): ${err instanceof Error ? err.message : String(err)}`))
      }, this.heartbeatIntervalMs)
      heartbeat.unref?.()

      try {
        const res = record.descriptor.lane === 'fast_cached_wire_rpc'
          ? await this.executeWireTurn(record, fullPrompt, startedAt, input)
          : await this.executeAcpTurn(record, fullPrompt, startedAt, input)
        if (res.stopReason === 'completed') {
          if (input.enforceSelfCheckAndEvidence && (!res.text.trim() || res.verifiedEvidenceRefs.length === 0)) {
            return {
              ...res,
              stopReason: 'error',
              errorMessage: 'Self-check failed: completed turn produced no host-verified tool evidence references',
            }
          }
          record.history.push({ role: 'user', content: input.prompt.slice(0, 4000) })
          if (res.text) record.history.push({ role: 'assistant', content: res.text.slice(0, 4000) })
          if (record.history.length > 40) record.history.splice(0, record.history.length - 40)
        }
        return res
      } finally {
        clearInterval(heartbeat)
        if (!record.recycled) {
          record.descriptor = { ...record.descriptor, state: 'warm_idle', lastTurnAtMs: this.nowMs() }
        }
      }
    } finally {
      releaseQueue()
    }
  }

  private buildHistoryPrefix(record: ManagedWarmRecord): string | undefined {
    if (record.history.length === 0) return undefined
    return wrapUntrustedData(JSON.stringify(record.history.slice(-20)), {
      nonce: record.historyNonce,
      source: 'conversation_history',
    }).wrapped
  }

  private async executeWireTurn(
    record: ManagedWarmRecord,
    prompt: string,
    startedAt: number,
    input: {
      onStreamEvent?: (event: WarmAgentStreamEvent) => void | Promise<void>
      timeoutMs?: number
      signal?: AbortSignal
    },
  ): Promise<WarmAgentTurnResult> {
    if (!this.modelRouter) {
      return {
        warmSessionId: record.descriptor.warmSessionId,
        text: '',
        stopReason: 'error',
        threadPreserved: true,
        verifiedEvidenceRefs: [],
        usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 },
        errorMessage: 'ModelRouter is not configured for fast_cached_wire_rpc lane',
      }
    }
    const effectiveSensitivity = resolveEffectiveSensitivity(
      record.trustDomain,
      record.descriptor.authority.maxSensitivity,
    )
    const turnAbort = new AbortController()
    record.activeWireAbort = turnAbort
    const combinedSignal = input.signal
      ? AbortSignal.any([input.signal, turnAbort.signal])
      : turnAbort.signal
    let text = ''
    let firstTokenMs: number | undefined
    let usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: undefined as number | undefined }
    const messages = [...record.history.slice(-20), { role: 'user' as const, content: prompt }]
    try {
      if (record.trustDomain.localOnly) assertModelRouterLocalOnly(this.modelRouter)
      for await (const chunk of this.modelRouter.streamTurn({
        instructions: record.systemPrompt ?? 'You are SupaMec Personal SuperAgent.',
        messages,
        tools: [],
        sensitivity: effectiveSensitivity,
        timeoutMs: input.timeoutMs,
        signal: combinedSignal,
      })) {
        if (record.recycled || combinedSignal.aborted) {
          return {
            warmSessionId: record.descriptor.warmSessionId,
            text,
            stopReason: 'aborted',
            threadPreserved: true,
            verifiedEvidenceRefs: [],
            usage,
            errorMessage: record.recycled ? 'Session recycled mid-turn' : 'Turn aborted',
          }
        }
        if (chunk.type === 'text_delta') {
          if (firstTokenMs === undefined) firstTokenMs = Math.max(0, this.nowMs() - startedAt)
          text += chunk.delta
          await input.onStreamEvent?.({ type: 'text_delta', warmSessionId: record.descriptor.warmSessionId, delta: chunk.delta })
        } else if (chunk.type === 'reasoning_delta') {
          await input.onStreamEvent?.({ type: 'reasoning_delta', warmSessionId: record.descriptor.warmSessionId, delta: chunk.delta })
        } else if (chunk.type === 'done' && chunk.response) {
          text = chunk.response.text || text
          usage = {
            inputTokens: chunk.response.usage.inputTokens,
            cachedInputTokens: chunk.response.usage.cachedInputTokens,
            outputTokens: chunk.response.usage.outputTokens,
            totalTokens: chunk.response.usage.totalTokens,
            estimatedCostUsd: chunk.response.usage.costUsd,
          }
        }
      }
      if (record.recycled || combinedSignal.aborted) {
        return {
          warmSessionId: record.descriptor.warmSessionId,
          text,
          stopReason: 'aborted',
          threadPreserved: true,
          verifiedEvidenceRefs: [],
          usage,
          errorMessage: record.recycled ? 'Session recycled mid-turn' : 'Turn aborted',
        }
      }
      return {
        warmSessionId: record.descriptor.warmSessionId,
        text,
        stopReason: 'completed',
        threadPreserved: true,
        verifiedEvidenceRefs: [],
        usage,
        ...(firstTokenMs !== undefined ? { latencyToFirstTokenMs: firstTokenMs } : {}),
      }
    } catch (error) {
      return {
        warmSessionId: record.descriptor.warmSessionId,
        text,
        stopReason: (record.recycled || combinedSignal.aborted) ? 'aborted' : 'error',
        threadPreserved: true,
        verifiedEvidenceRefs: [],
        usage,
        errorMessage: error instanceof Error ? error.message : String(error),
      }
    } finally {
      if (record.activeWireAbort === turnAbort) record.activeWireAbort = undefined
    }
  }

  private async executeAcpTurn(
    record: ManagedWarmRecord,
    prompt: string,
    startedAt: number,
    input: {
      onStreamEvent?: (event: WarmAgentStreamEvent) => void | Promise<void>
      timeoutMs?: number
      signal?: AbortSignal
    },
  ): Promise<WarmAgentTurnResult> {
    const registeredAdapter = this.runtimeRegistry.get(record.descriptor.runtimeId)
    if (!registeredAdapter) {
      return {
        warmSessionId: record.descriptor.warmSessionId,
        text: '',
        stopReason: 'error',
        threadPreserved: true,
        verifiedEvidenceRefs: [],
        usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 },
        errorMessage: `RuntimeAdapter not registered: ${record.descriptor.runtimeId}`,
      }
    }
    const warmId = record.descriptor.warmSessionId
    const leaseId = randomUUID()
    // Compute effective start configuration BEFORE pool.acquire() and forbid `extra` from widening authority.
    const extra = this.buildStartInput?.(record, prompt) ?? {}
    const authCheck = resolveWarmLaunchAuthority(record.descriptor.authority, record.trustDomain, extra, registeredAdapter)
    if (!authCheck.ok) {
      return {
        warmSessionId: warmId, text: '', stopReason: 'error', threadPreserved: true, verifiedEvidenceRefs: [],
        usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 },
        errorMessage: authCheck.errorMessage,
      }
    }
    const requestedPerm = authCheck.workspacePermission
    const requestedTier = authCheck.sandboxTier
    const effectiveSensitivity = authCheck.sensitivity

    const effectiveCwd = extra.cwd ?? record.cwd
    const effectiveWorktree = extra.worktreePath ?? record.descriptor.worktreePath
    const effectiveModel = extra.model?.trim() || undefined
    const effectiveSystemPrompt = extra.systemPrompt ?? record.systemPrompt ?? ''
    const effectiveMcp = extra.mcpServers ?? record.mcpServers
    const effectiveTimeoutMs = tighterLimit(extra.budget?.timeoutMs, tighterLimit(extra.timeoutMs, input.timeoutMs))
    const effectivePermissionBridge = extra.permissionBridge ?? record.permissionBridge
    const credentialFingerprint = isWarmCapableAdapter(registeredAdapter)
      ? registeredAdapter.credentialFingerprint?.()
      : undefined
    const allowedToolsHash = hashWarmStrings([
      ...(extra.allowedTools ?? record.allowedTools ?? []),
      `mcp:${hashWarmText(JSON.stringify(effectiveMcp ?? null))}`,
      `mountCore:${String(record.mountCoreMcpTools)}`,
    ])
    const systemPromptHash = hashWarmText(effectiveSystemPrompt)
    let tokenExpiresAtMs = extra.tokenExpiresAtMs
      ?? (extra.egressSessionToken ? this.nowMs() + DEFAULT_WARM_TOKEN_TTL_MS : undefined)

    let activeAdapter: RuntimeAdapter = registeredAdapter
    let handle: RuntimeSessionHandle | undefined
    let revokeToken = () => {}
    let forceDispose = false
    let pendingAbortCleanup: Promise<void> | undefined
    const toolStartedAt = new Map<string, number>()
    const evidenceRefs = new Set<string>()
    let text = ''
    let firstTokenMs: number | undefined
    let stopReason: WarmAgentTurnResult['stopReason'] = 'error'
    let errorMessage: string | undefined
    let lastContextCostUsd: number | undefined
    let usage: WarmAgentTurnResult['usage'] = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 }

    try {
      const reused = await this.pool.acquire(warmId, {
        owner: record.descriptor.owner,
        runtimeId: registeredAdapter.id,
        cwd: effectiveCwd,
        worktreePath: effectiveWorktree,
        model: effectiveModel,
        trustDomainId: record.trustDomain.domainId,
        workspacePermission: requestedPerm,
        sandboxTier: requestedTier,
        maxSensitivity: effectiveSensitivity,
        allowedToolsHash,
        systemPromptHash,
        ...(credentialFingerprint !== undefined ? { credentialFingerprint } : {}),
      })
      if (record.recycled || input.signal?.aborted) {
        if (reused) {
          reused.revokeToken()
          await reused.adapter.dispose(reused.handle).catch(err => diag(`dispose after pre-start abort (${warmId}): ${err instanceof Error ? err.message : String(err)}`))
        }
        return {
          warmSessionId: warmId, text: '', stopReason: 'aborted', threadPreserved: true,
          verifiedEvidenceRefs: [], usage, errorMessage: record.recycled ? 'Session recycled' : 'Aborted',
        }
      }
      if (reused) {
        activeAdapter = reused.adapter
        handle = reused.handle
        revokeToken = reused.revokeToken
        tokenExpiresAtMs = reused.tokenExpiresAtMs ?? tokenExpiresAtMs
        await reused.adapter.continueTurn(handle, {
          prompt,
          timeoutMs: effectiveTimeoutMs,
          permissionBridge: effectivePermissionBridge,
        })
      } else {
        const historyPrefix = this.buildHistoryPrefix(record)
        const promptForColdStart = !record.descriptor.nativeSessionId && historyPrefix
          ? `${historyPrefix}\n\n${prompt}`
          : prompt
        handle = await activeAdapter.start({
          ...extra,
          sessionId: warmId,
          runId: `warm_run_${record.descriptor.owner}`,
          usagePurpose: record.descriptor.role === 'chief' ? 'chief' : 'assistant',
          cwd: effectiveCwd,
          ...(effectiveWorktree ? { worktreePath: effectiveWorktree } : {}),
          ...(effectiveModel ? { model: effectiveModel } : {}),
          prompt: promptForColdStart,
          ...(historyPrefix ? { fallbackHistoryPrefix: historyPrefix } : {}),
          fallbackToNewOnLoadFailure: true,
          systemPrompt: effectiveSystemPrompt || undefined,
          sandboxTier: requestedTier,
          maxSensitivity: effectiveSensitivity,
          workspacePermission: requestedPerm,
          ...(record.descriptor.nativeSessionId ? { nativeSessionId: record.descriptor.nativeSessionId } : {}),
          ...(effectiveMcp ? { mcpServers: effectiveMcp } : {}),
          ...(effectivePermissionBridge ? { permissionBridge: effectivePermissionBridge } : {}),
          ...(effectiveTimeoutMs !== undefined ? { timeoutMs: effectiveTimeoutMs } : {}),
        })
        const priorNatCost = handle.resumedNativeSession !== false && handle.nativeSessionId
          ? (record.nativeSessionReportedCostUsd.get(handle.nativeSessionId) ?? 0)
          : 0
        handle.warmMeta = {
          ...(handle.warmMeta ?? {}),
          launchedWorkspacePermission: requestedPerm,
          launchedSandboxTier: requestedTier,
          launchedMaxSensitivity: effectiveSensitivity,
          launchedCwd: effectiveCwd,
          launchedWorktreePath: effectiveWorktree,
          ...(credentialFingerprint !== undefined ? { credentialFingerprint } : {}),
          processReportedCostUsd: priorNatCost,
        }
      }

      if (record.recycled || input.signal?.aborted) {
        forceDispose = true
        await activeAdapter.abort(handle, record.recycled ? 'recycled' : 'aborted').catch(err => diag(`post-start abort (${warmId}): ${err instanceof Error ? err.message : String(err)}`))
        return {
          warmSessionId: warmId, text: '', stopReason: 'aborted', threadPreserved: true,
          verifiedEvidenceRefs: [], usage, errorMessage: record.recycled ? 'Session recycled during start' : 'Aborted',
        }
      }

      record.activeHandle = { leaseId, adapter: activeAdapter, handle, revokeToken }
      if (handle.nativeSessionId) {
        record.descriptor = { ...record.descriptor, nativeSessionId: handle.nativeSessionId }
      }

      const onAbort = () => {
        if (!handle || record.activeHandle?.leaseId !== leaseId) return
        const h = handle
        const adp = activeAdapter
        pendingAbortCleanup = (async () => {
          const kept = isWarmCapableAdapter(adp) && adp.cancelTurnKeepingWarm
            ? await adp.cancelTurnKeepingWarm(h, 'aborted').catch(() => false)
            : false
          if (!kept && record.activeHandle?.leaseId === leaseId) {
            forceDispose = true
            await adp.abort(h, 'aborted').catch(err => diag(`force abort (${warmId}): ${err instanceof Error ? err.message : String(err)}`))
            await adp.dispose(h).catch(err => diag(`force dispose (${warmId}): ${err instanceof Error ? err.message : String(err)}`))
          }
        })()
      }
      if (input.signal?.aborted) onAbort()
      else input.signal?.addEventListener('abort', onAbort, { once: true })

      try {
        for await (const ev of activeAdapter.events(handle)) {
          if (record.recycled || input.signal?.aborted) {
            stopReason = 'aborted'
            errorMessage = record.recycled ? 'Session recycled mid-turn' : 'Turn aborted'
            break
          }
          if (ev.type === 'started' && ev.nativeSessionId) {
            record.descriptor = { ...record.descriptor, nativeSessionId: ev.nativeSessionId }
          } else if (ev.type === 'delta') {
            if (ev.channel !== 'reasoning') {
              if (firstTokenMs === undefined) firstTokenMs = Math.max(0, this.nowMs() - startedAt)
              text += ev.text
            }
            await input.onStreamEvent?.({
              type: ev.channel === 'reasoning' ? 'reasoning_delta' : 'text_delta',
              warmSessionId: warmId,
              delta: ev.text,
            })
          } else if (ev.type === 'tool_call') {
            const callId = ev.callId ?? randomUUID()
            toolStartedAt.set(callId, this.nowMs())
            await input.onStreamEvent?.({
              type: 'tool_start',
              warmSessionId: warmId,
              callId,
              toolName: ev.toolName,
              inputPreview: typeof ev.input === 'string' ? ev.input.slice(0, 200) : JSON.stringify(ev.input ?? {}).slice(0, 200),
            })
          } else if (ev.type === 'tool_result') {
            const callId = ev.callId ?? ''
            const durationMs = Math.max(0, this.nowMs() - (toolStartedAt.get(callId) ?? startedAt))
            toolStartedAt.delete(callId)
            // Only host-verified tool outputs may supply evidence refs (never model prose).
            if (!ev.isError) {
              for (const ref of extractVerifiedToolEvidenceRefs(ev.output)) evidenceRefs.add(ref)
            }
            await input.onStreamEvent?.({
              type: 'tool_end',
              warmSessionId: warmId,
              callId,
              toolName: ev.toolName,
              ok: !ev.isError,
              durationMs,
            })
          } else if (ev.type === 'usage' && typeof ev.costUsd === 'number' && Number.isFinite(ev.costUsd)) {
            lastContextCostUsd = ev.costUsd
          } else if (ev.type === 'completed') {
            if (record.recycled || input.signal?.aborted) {
              stopReason = 'aborted'
              errorMessage = record.recycled ? 'Session recycled mid-turn' : 'Turn aborted'
              break
            }
            text = ev.text || text
            if (ev.nativeSessionId) record.descriptor = { ...record.descriptor, nativeSessionId: ev.nativeSessionId }
            const completedCost = ev.usage?.costUsd
            const natId = ev.nativeSessionId ?? handle.nativeSessionId ?? record.descriptor.nativeSessionId
            const prevProcessCost = handle.warmMeta?.processReportedCostUsd ?? 0
            let turnCostUsd: number | undefined = completedCost
            if (turnCostUsd === undefined && lastContextCostUsd !== undefined) {
              turnCostUsd = lastContextCostUsd >= prevProcessCost
                ? lastContextCostUsd - prevProcessCost
                : lastContextCostUsd
            }
            if (lastContextCostUsd !== undefined) {
              if (handle.warmMeta) handle.warmMeta.processReportedCostUsd = lastContextCostUsd
              if (natId) record.nativeSessionReportedCostUsd.set(natId, lastContextCostUsd)
            }
            if (ev.usage) {
              usage = {
                inputTokens: ev.usage.inputTokens,
                cachedInputTokens: ev.usage.cachedInputTokens,
                outputTokens: ev.usage.outputTokens,
                totalTokens: ev.usage.totalTokens,
                ...(turnCostUsd !== undefined ? { estimatedCostUsd: turnCostUsd } : {}),
              }
            } else if (turnCostUsd !== undefined) {
              usage = { ...usage, estimatedCostUsd: turnCostUsd }
            }
            stopReason = ev.stopReason === 'max_tokens' || ev.stopReason === 'max_turn_requests'
              ? 'budget_exceeded'
              : 'completed'
            if (ev.stopReason === 'max_turn_requests') {
              errorMessage = 'ACP agent reached max_turn_requests turn cap'
            }
            break
          } else if (ev.type === 'aborted') {
            stopReason = 'aborted'
            errorMessage = ev.reason
            break
          } else if (ev.type === 'error' && ev.fatal !== false) {
            stopReason = ev.code === 'timeout' ? 'timeout' : 'error'
            errorMessage = ev.message
            break
          }
        }
      } finally {
        input.signal?.removeEventListener('abort', onAbort)
        if (pendingAbortCleanup) await pendingAbortCleanup
      }
    } catch (error) {
      stopReason = input.signal?.aborted || record.recycled ? 'aborted' : 'error'
      errorMessage = error instanceof Error ? error.message : String(error)
    } finally {
      if (record.activeHandle?.leaseId === leaseId) record.activeHandle = undefined
      if (handle) {
        const liveFingerprint = isWarmCapableAdapter(activeAdapter)
          ? activeAdapter.credentialFingerprint?.()
          : undefined
        const parked = !record.recycled
          && !forceDispose
          && (credentialFingerprint === undefined || liveFingerprint === credentialFingerprint)
          && isWarmCapableAdapter(activeAdapter)
          && this.pool.park({
            sessionId: warmId,
            owner: record.descriptor.owner,
            role: record.descriptor.role,
            trustDomainId: record.trustDomain.domainId,
            runtimeId: activeAdapter.id,
            cwd: effectiveCwd,
            ...(effectiveWorktree ? { worktreePath: effectiveWorktree } : {}),
            model: handle.appliedModel || effectiveModel || '',
            workspacePermission: requestedPerm,
            sandboxTier: requestedTier,
            maxSensitivity: effectiveSensitivity,
            allowedToolsHash,
            systemPromptHash,
            ...(credentialFingerprint !== undefined ? { credentialFingerprint } : {}),
            ...(tokenExpiresAtMs !== undefined ? { tokenExpiresAtMs } : {}),
            adapter: activeAdapter,
            handle,
            revokeToken,
            lastTurnAtMs: this.nowMs(),
          })
        if (!parked) {
          revokeToken()
          await activeAdapter.dispose(handle).catch(err => diag(`dispose failed (${warmId}): ${err instanceof Error ? err.message : String(err)}`))
        }
      }
    }

    return {
      warmSessionId: warmId,
      text,
      stopReason,
      threadPreserved: true,
      verifiedEvidenceRefs: [...evidenceRefs],
      usage,
      ...(firstTokenMs !== undefined ? { latencyToFirstTokenMs: firstTokenMs } : {}),
      ...(errorMessage ? { errorMessage } : {}),
    }
  }

  async executeStructuredDecision<QKey extends string>(input: {
    readonly owner: string
    readonly spec: TypedDecisionSpec<QKey>
    readonly trustDomain?: TrustDomain
    readonly isolatedCleanContext?: boolean
    readonly timeoutMs?: number
  }): Promise<TypedDecisionResult<QKey>> {
    if (!this.modelRouter) throw new Error('ModelRouter is required for executeStructuredDecision')
    return runStructuredRubricDecision(this.modelRouter, this.nowMs, input)
  }

  listWarmSessions(owner: string): readonly WarmAgentSessionDescriptor[] {
    return [...this.records.values()]
      .filter(r => !r.recycled && r.descriptor.owner === owner && r.descriptor.state !== 'terminated')
      .map(r => r.descriptor)
  }

  async recycleWarmSession(warmSessionId: string, reason: string): Promise<void> {
    const record = this.records.get(warmSessionId)
    if (record) {
      record.recycled = true
      record.descriptor = { ...record.descriptor, state: 'terminated' }
      this.records.delete(warmSessionId)
      for (const [k, v] of this.keyToWarmId.entries()) {
        if (v === warmSessionId) this.keyToWarmId.delete(k)
      }
      if (record.activeWireAbort) {
        record.activeWireAbort.abort(new Error(reason))
        record.activeWireAbort = undefined
      }
      if (record.activeHandle) {
        const { adapter, handle, revokeToken } = record.activeHandle
        record.activeHandle = undefined
        revokeToken()
        await adapter.abort(handle, reason).catch(err => diag(`recycle abort failed (${warmSessionId}): ${err instanceof Error ? err.message : String(err)}`))
        await adapter.dispose(handle).catch(err => diag(`recycle dispose failed (${warmSessionId}): ${err instanceof Error ? err.message : String(err)}`))
      }
    }
    await this.pool.evict(warmSessionId)
  }

  async disposeAll(): Promise<void> {
    for (const id of [...this.records.keys()]) {
      await this.recycleWarmSession(id, 'dispose_all')
    }
    await this.pool.disposeAll()
    this.records.clear()
    this.keyToWarmId.clear()
  }
}
