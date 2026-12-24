import {
  client, ndJsonStream, PROTOCOL_VERSION, RequestError,
  type ClientConnection, type ContentBlock, type InitializeResponse, type NewSessionResponse,
  type PromptResponse, type SessionConfigOption, type SessionModeState, type ToolCallUpdate,
} from '@agentclientprotocol/sdk'
import { spawn, type ChildProcess } from 'node:child_process'
import { isAbsolute, resolve } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { MCP_SERVER_NAME } from '../mcp/server/env.ts'
import { usageCostUsd } from '../model/router/pricing.ts'
import type { UsageLedger, UsageReading, UsageTicket } from '../model/usage.ts'
import { acpPermissionDisposition, acpToolScope, acpWorkspace, resolveInsideRoot } from './acp-adapter/client-policy.ts'
import { claudeChiefSession } from './acp-adapter/claude-chief.ts'
import { acpLineDecoder } from './acp-adapter/line-transport.ts'
import {
  CANCELLED_PERMISSION, chooseSessionMode, coreToolName, mapSessionUpdate, matchModelValue, modeControl,
  modelControl, readTextWithinRoot, selectPermissionOutcome, toAcpMcpServers, writeTextWithinRoot,
} from './acp-adapter/protocol.ts'
import { promptResult, promptUsage } from './acp-adapter/prompt-receipt.ts'
import {
  AGENT_CANCELLED_TURN, type AcpRuntimeAdapterOptions, type AcpSessionState, type AcpTurn, type SpawnProcessFn, type TurnEnd,
} from './acp-adapter/types.ts'
import { isProgramCommand } from './acp-launch.ts'
import { spawnWithProtectedSettings } from './programs/launch.ts'
import {
  AsyncEventQueue, normalizeWorkspacePermission, terminateProcessGroup,
  type RuntimeAdapter, type RuntimeCapabilities, type RuntimeEvent, type RuntimePermissionBridge,
  type RuntimePermissionDecision, type RuntimeProbeInput, type RuntimeProbeResult,
  type RuntimeSessionHandle, type RuntimeStartInput, type RuntimeSteerInput, type RuntimeSwitchModelResult,
} from './adapter.ts'
import { assertSensitivityAllowed, defaultBinaryResolver, sanitizeChildEnv, type SandboxBinaryResolver } from './sandbox.ts'
import { RuntimeSandboxError } from './sandbox-error.ts'
import { ACP_TIERS } from './types.ts'

export type { AcpAgentConfig, AcpRuntimeAdapterOptions, SpawnProcessFn } from './acp-adapter/types.ts'

const IDENTITY_ENV_KEYS: readonly string[] = Object.freeze(['USER', 'LOGNAME', 'SHELL'])

/**
 * Drives an owner-installed coding agent over the Agent Client Protocol. The agent runs unwrapped
 * with the real HOME inside the session worktree; every tool call it asks about goes through the
 * host permission bridge, and only one-shot answers are ever given.
 */
export class AcpRuntimeAdapter implements RuntimeAdapter {
  readonly id: string
  private readonly command: string | undefined
  private readonly args: readonly string[]
  private readonly env: Readonly<Record<string, string>>
  private readonly ephemeral: boolean
  private readonly mode: string | undefined
  private readonly confined: boolean
  private readonly modelPrefix: string
  private readonly refuseModel: AcpRuntimeAdapterOptions['refuseModel']
  private readonly rpcTimeoutMs: number
  private readonly cancelGraceMs: number
  private readonly spawnFn: SpawnProcessFn
  private readonly binaryResolver: SandboxBinaryResolver
  private readonly getUsage?: () => UsageLedger | undefined
  private readonly usageAttribution?: AcpRuntimeAdapterOptions['usageAttribution']
  private readonly allowLocalOnlyL4: boolean
  private readonly sessions = new Map<string, AcpSessionState>()

  constructor(opts: AcpRuntimeAdapterOptions = {}) {
    this.id = opts.id ?? 'acp'
    this.command = opts.command
    this.args = opts.args ?? []
    this.env = opts.env ?? {}
    this.ephemeral = opts.ephemeral ?? false
    this.mode = opts.mode
    this.confined = opts.confined ?? false
    this.modelPrefix = opts.modelPrefix ?? ''
    this.refuseModel = opts.refuseModel
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? 30_000
    this.cancelGraceMs = opts.cancelGraceMs ?? 10_000
    this.spawnFn = opts.spawnFn ?? ((cmd, args, options) => {
      if (process.platform === 'darwin') return spawnWithProtectedSettings(cmd, args, options)
      return spawn(cmd, args, options)
    })
    this.binaryResolver = opts.binaryResolver ?? defaultBinaryResolver
    this.getUsage = opts.getUsage
    this.usageAttribution = opts.usageAttribution
    this.allowLocalOnlyL4 = opts.allowLocalOnlyL4 === true
  }

  capabilities(): RuntimeCapabilities {
    return {
      supportsHotModelSwitch: true,
      supportsPendingOnIdleModelSwitch: false,
      supportsNativeFork: false,
      supportsLiveSteer: true,
      supportsSteer: true,
      supportsAskMode: true,
      supportsTokenUsage: true,
      supportedWorkspacePermissions: ['read_only', 'accept_edits', 'ask'],
      defaultSandboxTier: 'seatbelt_ro',
      supportedSandboxTiers: ACP_TIERS,
      supportsStreaming: true,
    }
  }

  private executable(command: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
    if (!command || !isProgramCommand(command)) return undefined
    const binary = this.binaryResolver(command, { ...env, ...this.env })
    return binary && isProgramCommand(binary) ? resolve(binary) : undefined
  }

  async probe(input: RuntimeProbeInput = {}): Promise<RuntimeProbeResult> {
    const resolved = this.executable(this.command, input.env ?? process.env)
    return {
      available: Boolean(resolved),
      missingDependencies: resolved ? [] : ['acp agent command'],
      canaryPassed: Boolean(resolved),
      canaryDetail: resolved ? 'ACP agent available' : 'ACP agent command is not configured or not on PATH',
      supportedTiers: resolved ? [...ACP_TIERS] : [],
    }
  }

  async start(input: RuntimeStartInput): Promise<RuntimeSessionHandle> {
    if (!(this.allowLocalOnlyL4 && input.maxSensitivity === 'l4')) {
      assertSensitivityAllowed(this.id, input.sandboxTier, input.maxSensitivity)
    }
    if (!ACP_TIERS.includes(input.sandboxTier)) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId: this.id,
        tier: input.sandboxTier,
        detail: `ACP agents run in their own sandbox; tier ${input.sandboxTier} is not supported`,
      })
    }
    if (this.refuseModel?.(input.model)) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId: this.id, tier: input.sandboxTier, detail: 'A Claude subscription runs only in Claude Code; choose another model for this program',
      })
    }
    const command = this.executable(input.command ?? this.command, input.baseEnv ?? process.env)
    if (!command) {
      throw new RuntimeSandboxError('missing_dependency', {
        runtimeId: this.id,
        tier: input.sandboxTier,
        detail: 'ACP agent command is not configured or not on PATH',
      })
    }
    const permission = normalizeWorkspacePermission(input.workspacePermission)
      ?? (input.sandboxTier === 'seatbelt_ro' ? 'read_only' : undefined)
    const readOnly = permission === 'read_only'
    const workspace = acpWorkspace(input.worktreePath ?? input.cwd)
    const env = this.buildEnv(input)
    let child: ChildProcess
    try {
      child = this.spawnFn(command, [...this.args, ...(input.args ?? []), ...(input.commandArgs ?? [])], {
        cwd: workspace.cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
        ...(input.confineToWorkspace && { confineTo: [workspace.root, ...(input.sessionTmpDir ? [input.sessionTmpDir] : [])] }),
      })
    } catch {
      throw new Error('Failed to launch the ACP agent')
    }
    const handle: RuntimeSessionHandle = {
      sessionId: input.sessionId,
      runId: input.runId,
      runtimeId: this.id,
      pid: child.pid,
      pgid: child.pid,
      sandboxTier: input.sandboxTier,
      desiredSandboxTier: input.sandboxTier,
      appliedSandboxTier: input.sandboxTier,
      desiredModel: input.model,
      appliedEvidence: 'acp_agent_native_sandbox',
      usedTokens: 0,
      worktreePath: input.worktreePath,
    }

    let state: AcpSessionState | undefined
    const connection = this.connect(child, () => state, readOnly)
    state = {
      handle,
      usagePurpose: input.usagePurpose ?? 'assistant',
      child,
      connection,
      queue: new AsyncEventQueue<RuntimeEvent>(),
      workspace,
      nativeSessionId: input.nativeSessionId ?? '',
      replaying: false,
      model: null,
      turn: null,
      turnTimeoutMs: input.timeoutMs ?? input.budget?.timeoutMs,
      permissionBridge: input.permissionBridge,
      readOnly,
      coreMounted: Array.isArray(input.mcpServers) && input.mcpServers.some(s => (s as { name?: unknown })?.name === MCP_SERVER_NAME),
      closing: false,
      disposed: false,
      exited: false,
      warmIdle: false,
    }
    const session = state
    this.sessions.set(input.sessionId, session)
    child.stdin?.on('error', () => undefined)
    // The CLI can print local paths and account details to stderr, including on normal exit.
    child.stderr?.resume()
    child.on('error', () => {
      this.push(session, { type: 'error', code: 'spawn_error', message: 'Failed to launch the ACP agent', fatal: true })
    })
    child.on('close', (code, signal) => {
      session.exited = true
      connection.close()
      if (!session.closing && session.turn) {
        this.push(session, {
          type: 'error',
          code: 'agent_exited',
          message: `ACP agent exited mid-turn (code=${String(code)})`,
          fatal: true,
        })
      }
      this.push(session, { type: 'exited', exitCode: code, signal })
      session.queue.close()
    })

    try {
      const prompt = await this.openSession(session, this.ephemeral ? { ...input, nativeSessionId: undefined } : input, permission)
      this.push(session, { type: 'started', pid: handle.pid, pgid: handle.pgid, nativeSessionId: handle.nativeSessionId })
      this.runTurn(session, prompt)
      return handle
    } catch {
      await this.dispose(handle)
      throw new Error(`ACP agent '${this.id}' failed to start`)
    }
  }

  async steer(handle: RuntimeSessionHandle, input: RuntimeSteerInput): Promise<void> {
    const state = this.requireSession(handle.sessionId)
    this.setProcessRef(state, true)
    state.warmIdle = false
    if (state.turn && !(await this.endTurn(state, 'steer', 'steered'))) {
      const msg = `ACP agent '${this.id}' did not acknowledge cancellation; cannot steer`
      this.push(state, { type: 'error', code: 'cancel_failed', message: msg, fatal: true })
      await this.abort(handle, 'cancel_failed')
      await this.dispose(handle)
      throw new Error(msg)
    }
    if (state.closing || state.disposed) return
    const prefix = input.action === 'conclude_now' ? '[Conclude now] ' : input.action === 'rethink' ? '[Rethink] ' : ''
    this.push(state, { type: 'steered', message: input.message })
    this.runTurn(state, [{ type: 'text', text: `${prefix}${input.message}` }])
  }

  /** True while this session still has an alive, non-closing, non-disposed process & connection. */
  hasSession(sessionId: string): boolean {
    const state = this.sessions.get(sessionId)
    if (!state || state.disposed || state.closing || state.exited) return false
    return state.child.exitCode === null && state.child.signalCode === null && !state.connection.signal.aborted
  }

  /** True when this session's underlying ACP child process is alive, idle, and ready for instant warm reuse (A2). */
  isSessionWarm(sessionId: string): boolean {
    const state = this.sessions.get(sessionId)
    if (!state || state.disposed || state.closing || state.exited || state.turn) return false
    return state.child.exitCode === null && state.child.signalCode === null && !state.connection.signal.aborted
  }

  /** Parks a warm idle ACP process so it stays resident across turns without blocking short-lived process exit. */
  parkWarm(handle: RuntimeSessionHandle): boolean {
    const state = this.sessions.get(handle.sessionId)
    if (!state || state.disposed || state.closing || state.exited || state.turn) return false
    state.warmIdle = true
    this.setProcessRef(state, false)
    return true
  }

  /**
   * Executes a subsequent turn on an already-warm persistent ACP process without respawning or
   * re-running `initialize` / `session/new`. Replaces the per-turn event queue so new consumers
   * observe only this turn's streaming deltas, tool events, and completion receipt.
   */
  async continueTurn(
    handle: RuntimeSessionHandle,
    input: { prompt: string; timeoutMs?: number; permissionBridge?: RuntimePermissionBridge },
  ): Promise<void> {
    const state = this.requireSession(handle.sessionId)
    if (state.exited || state.closing || state.child.exitCode !== null || state.child.signalCode !== null || state.connection.signal.aborted) {
      await this.dispose(handle)
      throw new Error(`ACP warm session is no longer alive: ${handle.sessionId}`)
    }
    if (state.turn && !(await this.endTurn(state, 'steer', 'new_turn'))) {
      await this.dispose(handle)
      throw new Error(`ACP agent '${this.id}' did not acknowledge cancellation; cannot continue warm turn`)
    }
    if (state.closing || state.disposed || state.exited || state.connection.signal.aborted) {
      await this.dispose(handle)
      throw new Error(`ACP warm session closed before turn start: ${handle.sessionId}`)
    }
    state.warmIdle = false
    this.setProcessRef(state, true)
    state.turnTimeoutMs = input.timeoutMs
    state.permissionBridge = input.permissionBridge
    state.queue = new AsyncEventQueue<RuntimeEvent>()
    this.push(state, { type: 'started', pid: handle.pid, pgid: handle.pgid, nativeSessionId: handle.nativeSessionId })
    this.runTurn(state, [{ type: 'text', text: input.prompt }])
  }

  /** Cooperatively cancels the active turn while keeping the warm ACP process alive for follow-ups. */
  async cancelTurnKeepingWarm(handle: RuntimeSessionHandle, reason = 'cancelled'): Promise<boolean> {
    const state = this.sessions.get(handle.sessionId)
    if (!state || state.disposed || state.closing || state.exited) return false
    if (!state.turn) return true
    const settled = await this.endTurn(state, 'abort', reason)
    if (settled && !state.exited && !state.connection.signal.aborted) {
      this.parkWarm(handle)
      return true
    }
    return false
  }

  private setProcessRef(state: AcpSessionState, active: boolean): void {
    type Refable = { ref?: () => void; unref?: () => void }
    const method = active ? 'ref' : 'unref'
    ;(state.child as unknown as Refable)[method]?.()
    ;(state.child.stdin as unknown as Refable | null)?.[method]?.()
    ;(state.child.stdout as unknown as Refable | null)?.[method]?.()
    ;(state.child.stderr as unknown as Refable | null)?.[method]?.()
  }

  events(handle: RuntimeSessionHandle): AsyncIterable<RuntimeEvent> {
    const state = this.sessions.get(handle.sessionId)
    if (state) return state.queue
    const empty = new AsyncEventQueue<RuntimeEvent>(1)
    empty.close()
    return empty
  }

  async switchModel(handle: RuntimeSessionHandle, model: string): Promise<RuntimeSwitchModelResult> {
    const state = this.requireSession(handle.sessionId)
    const control = state.model
    const value = control ? matchModelValue(control.available, model) : undefined
    if (!control || !value || typeof control.via !== 'object' || this.refuseModel?.(model)) {
      return { status: 'unsupported', desiredModel: model, ...(control ? { appliedModel: control.current } : {}) }
    }
    await this.applyModel(state, control.via.configId, value)
    handle.desiredModel = model
    handle.appliedModel = value
    this.push(state, { type: 'model_switched', model: value, status: 'applied', evidence: 'acp_set_config_option' })
    return { status: 'applied', desiredModel: model, appliedModel: value, evidence: 'acp_set_config_option' }
  }

  private async applyModel(state: AcpSessionState, configId: string, value: string): Promise<void> {
    const res = await this.rpc('session/set_config_option', (options) => state.connection.agent.request(
      'session/set_config_option', { sessionId: state.nativeSessionId, configId, value: this.modelPrefix + value }, options,
    ))
    state.model = modelControl(res.configOptions, this.modelPrefix)
    if (state.model?.current !== value) throw new Error('ACP agent did not confirm the requested model')
  }

  /** Cooperative cancel: answer open permission prompts `cancelled`, send `session/cancel`, wait for the turn to end, then tear down. */
  async abort(handle: RuntimeSessionHandle, reason = 'aborted'): Promise<void> {
    const state = this.sessions.get(handle.sessionId)
    if (!state || state.closing || state.disposed) return
    state.closing = true
    if (state.turn) await this.endTurn(state, 'abort', reason)
    else this.push(state, { type: 'aborted', reason })
    state.connection.close()
    await terminateProcessGroup(handle.pid, handle.pgid, { graceMs: 300 })
  }

  async dispose(handle: RuntimeSessionHandle): Promise<void> {
    const state = this.sessions.get(handle.sessionId)
    if (!state) return
    state.closing = true
    state.disposed = true
    this.sessions.delete(handle.sessionId)
    clearTimeout(state.timeoutTimer)
    state.turn?.controller.abort('disposed')
    state.connection.close()
    try {
      state.child.stdin?.end()
    } catch {
      // stdin already closed
    }
    if (!state.exited) await terminateProcessGroup(handle.pid, handle.pgid, { graceMs: 300 })
    state.queue.close()
  }

  private buildEnv(input: RuntimeStartInput): Record<string, string> {
    const base = input.baseEnv ?? process.env
    const identity = Object.fromEntries(IDENTITY_ENV_KEYS.flatMap((k) => (base[k] ? [[k, base[k]]] : [])))
    return {
      ...sanitizeChildEnv({
        baseEnv: base,
        envAllowlist: input.envAllowlist,
        egressSessionToken: input.egressSessionToken,
        sessionTmpDir: input.sessionTmpDir,
        runtimeId: this.id,
        tier: input.sandboxTier,
        extraEnv: { GIT_CONFIG_GLOBAL: undefined, GIT_CONFIG_NOSYSTEM: undefined },
      }),
      ...identity,
      ...this.env,
    }
  }

  private connect(
    child: ChildProcess,
    current: () => AcpSessionState | undefined,
    readOnly: boolean,
  ): ClientConnection {
    if (!child.stdin || !child.stdout) throw new Error('ACP agent was spawned without stdio pipes')
    const owned = (sessionId: string): AcpSessionState => {
      const state = current()
      if (!state || state.disposed || sessionId !== state.nativeSessionId) throw RequestError.invalidParams({ sessionId }, 'Unknown session')
      return state
    }
    const authorize = async (
      state: AcpSessionState,
      tool: ToolCallUpdate,
      signal: AbortSignal,
      source: 'permission' | 'write',
    ): Promise<RuntimePermissionDecision | 'cancelled'> => {
      const turn = state.turn
      if (!turn || state.closing || state.exited) return 'cancelled'
      const cancelled = AbortSignal.any([signal, state.connection.signal, turn.controller.signal])
      if (cancelled.aborted) return 'cancelled'
      // Core checks its own tools where they run, against the owner's policy and the real arguments.
      const named = Boolean(tool.name || tool.title)
      if (source === 'permission' && state.coreMounted
        && (named ? coreToolName(tool) : turn.tools.get(tool.toolCallId)?.core)) return 'allow'
      const permissionBridge = state.permissionBridge
      if (!permissionBridge) return 'reject'
      const scope = acpToolScope(tool, source === 'permission' ? turn.toolScopes.get(tool.toolCallId) : undefined)
      if (source === 'permission') turn.toolScopes.set(tool.toolCallId, scope)
      const access = acpPermissionDisposition({
        workspace: state.workspace, sessionId: state.nativeSessionId, tool, source, readOnly, confined: this.confined,
        writeGrants: turn.writeGrants, scope,
      })
      if (access.disposition === 'deny') return 'reject'
      if (access.disposition === 'allow') return 'allow'

      const answer = raceAbort(permissionBridge(access.request, cancelled).catch(() => 'reject' as const), cancelled)
      turn.permissions.add(answer)
      const decision = await answer
      turn.permissions.delete(answer)
      if (cancelled.aborted || state.turn !== turn) return 'cancelled'
      if (decision !== 'allow') return decision
      if (source === 'permission' && turn.toolScopes.get(tool.toolCallId) !== scope) return 'reject'
      try {
        for (const [path, target] of access.paths) {
          if (resolveInsideRoot(state.workspace, path) !== target) return 'reject'
        }
      } catch {
        return 'reject'
      }
      if (source === 'permission' && access.request.kind === 'edit') {
        for (const target of access.paths.values()) turn.writeGrants.set(target, tool.toolCallId)
      }
      return 'allow'
    }
    const app = client({ name: 'supamec' })
      .onRequest('session/request_permission', async ({ params, signal }) => {
        const state = owned(params.sessionId)
        const once = params.options.find(option => option.kind === 'allow_once')
        if (!once || params.options.some(option => option !== once && option.optionId === once.optionId)) {
          return selectPermissionOutcome(params.options, 'reject')
        }
        const decision = await authorize(state, params.toolCall, signal, 'permission')
        return decision === 'cancelled' ? CANCELLED_PERMISSION : selectPermissionOutcome(params.options, decision)
      })
      .onRequest('fs/read_text_file', ({ params }) => ({ content: readTextWithinRoot(owned(params.sessionId).workspace, params) }))
      .onNotification('session/update', ({ params }) => {
        const state = current()
        if (!state || state.disposed || state.replaying || params.sessionId !== state.nativeSessionId) return
        const update = params.update
        const turn = state.turn
        if (turn?.endedBy) return
        if (turn && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')) {
          const previous = turn.toolScopes.get(update.toolCallId)
          const next = update.status === 'completed' || update.status === 'failed' ? undefined : acpToolScope(update, previous)
          if (next) turn.toolScopes.set(update.toolCallId, next)
          else turn.toolScopes.delete(update.toolCallId)
          if (previous !== next) {
            for (const [path, id] of turn.writeGrants) {
              if (id === update.toolCallId) turn.writeGrants.delete(path)
            }
          }
        }
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text' && state.turn) state.turn.text += update.content.text
        if (update.sessionUpdate === 'usage_update') state.handle.usedTokens = update.used
        if (update.sessionUpdate === 'config_option_update') state.model = modelControl(update.configOptions, this.modelPrefix)
        let toolName: string | undefined
        if (turn && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')) {
          const core = state.coreMounted ? coreToolName(update) : undefined
          const name = core ?? (update.name || update.title)
          if (name && (core || !turn.tools.get(update.toolCallId)?.core)) turn.tools.set(update.toolCallId, { name, core: Boolean(core) })
          toolName = turn.tools.get(update.toolCallId)?.name
        }
        for (const event of mapSessionUpdate(update, this.base(state), toolName)) state.queue.push(event)
      })
    if (!readOnly) {
      app.onRequest('fs/write_text_file', async ({ params, signal, requestId }) => {
        const state = owned(params.sessionId)
        const turn = state.turn
        if (!turn || !state.permissionBridge || !isAbsolute(params.path)) throw RequestError.invalidParams(undefined, 'Invalid ACP write')
        const decision = await authorize(state, {
          kind: 'edit', toolCallId: `fs/write_text_file:${requestId}`, title: `Write ${params.path}`,
          rawInput: { path: params.path },
        }, signal, 'write')
        if (decision !== 'allow' || turn !== state.turn || turn.controller.signal.aborted || signal.aborted) {
          throw RequestError.requestCancelled(undefined, 'ACP write denied')
        }
        writeTextWithinRoot(state.workspace, params.path, params.content)
        return {}
      })
    }
    const stdout = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
    const stream = ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      stdout.pipeThrough(acpLineDecoder()),
    )
    return app.connect(stream)
  }

  /** Initializes, opens (load, resume or new) and configures the session; returns the first prompt. */
  private async openSession(
    state: AcpSessionState,
    input: RuntimeStartInput,
    permission: ReturnType<typeof normalizeWorkspacePermission>,
  ): Promise<ContentBlock[]> {
    const agent = state.connection.agent
    const init: InitializeResponse = await this.rpc('initialize', (options) => agent.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: permission !== 'read_only' && Boolean(input.permissionBridge) }, session: { notices: {} } },
      clientInfo: { name: 'supamec', version: '0.1.0' },
    }, options))
    if (init.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(`agent speaks ACP protocol ${String(init.protocolVersion)}, expected ${PROTOCOL_VERSION}`)
    }
    const caps = init.agentCapabilities ?? {}
    const mcpServers = toAcpMcpServers(input.mcpServers, caps.mcpCapabilities ?? undefined)
    const chief = input.usagePurpose === 'chief' && permission === 'read_only' && state.coreMounted
      ? claudeChiefSession(init.agentInfo?.name) : undefined
    const session = { cwd: state.workspace.cwd, mcpServers, ...(chief ? { _meta: chief.meta } : {}) }
    const systemPrompt = input.systemPrompt?.trim()
    const loading = input.nativeSessionId && caps.loadSession
    const systemPromptSpec = systemPrompt && caps.sessionCapabilities?.systemPrompt
      ? { mode: 'append' as const, content: [{ type: 'text' as const, text: systemPrompt }] }
      : undefined

    let opened: { modes?: SessionModeState | null; configOptions?: SessionConfigOption[] | null }
    let systemPromptAttachedViaRpc = false
    let historyFallbackPrefix = ''
    let resumedExisting = false
    const openNewSession = async (injectFallbackHistory: boolean) => {
      const created: NewSessionResponse = await this.rpc('session/new', (options) => agent.request('session/new', {
        ...session, ...(systemPromptSpec ? { systemPrompt: systemPromptSpec } : {}),
      }, options))
      state.nativeSessionId = created.sessionId
      systemPromptAttachedViaRpc = Boolean(systemPromptSpec)
      resumedExisting = false
      if (injectFallbackHistory && input.fallbackHistoryPrefix?.trim()) {
        historyFallbackPrefix = `${input.fallbackHistoryPrefix.trim()}\n\n`
      }
      return created
    }

    if (loading) {
      state.replaying = true
      try {
        opened = await this.rpc('session/load', (options) => agent.request('session/load', {
          sessionId: state.nativeSessionId, ...session,
        }, options))
        resumedExisting = true
      } catch (err) {
        state.replaying = false
        if (!input.fallbackToNewOnLoadFailure || state.exited || state.connection.signal.aborted) throw err
        process.stderr.write(`[supamec][acp-adapter] session/load failed for stale '${state.nativeSessionId}', falling back to session/new: ${err instanceof Error ? err.message : String(err)}\n`)
        state.nativeSessionId = ''
        opened = await openNewSession(true)
      } finally {
        state.replaying = false
      }
    } else if (input.nativeSessionId && caps.sessionCapabilities?.resume) {
      try {
        opened = await this.rpc('session/resume', (options) => agent.request('session/resume', {
          sessionId: state.nativeSessionId, ...session, ...(systemPromptSpec ? { systemPrompt: systemPromptSpec } : {}),
        }, options))
        systemPromptAttachedViaRpc = Boolean(systemPromptSpec)
        resumedExisting = true
      } catch (err) {
        if (!input.fallbackToNewOnLoadFailure || state.exited || state.connection.signal.aborted) throw err
        process.stderr.write(`[supamec][acp-adapter] session/resume failed for stale '${state.nativeSessionId}', falling back to session/new: ${err instanceof Error ? err.message : String(err)}\n`)
        state.nativeSessionId = ''
        opened = await openNewSession(true)
      }
    } else {
      opened = await openNewSession(Boolean(input.nativeSessionId))
    }
    state.handle.resumedNativeSession = resumedExisting
    const promptPrefix = systemPrompt && !systemPromptAttachedViaRpc ? `${systemPrompt}\n\n` : ''
    if (!this.ephemeral) state.handle.nativeSessionId = state.nativeSessionId

    const mode = modeControl(opened.modes, opened.configOptions)
    if (mode) {
      const choice = chooseSessionMode(mode.current, mode.available, permission, this.mode ?? chief?.mode)
      if (choice.change && mode.via === 'mode') {
        await this.rpc('session/set_mode', (options) => agent.request('session/set_mode', { sessionId: state.nativeSessionId, modeId: choice.modeId }, options))
      } else if (choice.change && typeof mode.via === 'object') {
        const configId = mode.via.configId
        const res = await this.rpc('session/set_config_option', (options) => agent.request('session/set_config_option', {
          sessionId: state.nativeSessionId, configId, value: choice.modeId,
        }, options))
        if (modeControl(null, res.configOptions)?.current !== choice.modeId) throw new Error('ACP agent did not confirm the requested mode')
        opened = { ...opened, configOptions: res.configOptions }
      }
    }

    state.model = modelControl(opened.configOptions, this.modelPrefix)
    if (input.model && state.model && input.model !== state.model.current) {
      const wanted = matchModelValue(state.model.available, input.model)
      if (!wanted || typeof state.model.via !== 'object') throw new Error('ACP agent does not offer the requested model')
      await this.applyModel(state, state.model.via.configId, wanted)
    }
    state.handle.appliedModel = state.model?.current
    return [{ type: 'text', text: `${promptPrefix}${historyFallbackPrefix}${input.prompt}` }]
  }

  private runTurn(state: AcpSessionState, prompt: ContentBlock[]): void {
    const { activeModel, pricing } = this.resolveTurnPricing(state)
    const turn: AcpTurn = {
      controller: new AbortController(),
      permissions: new Set(),
      toolScopes: new Map(),
      tools: new Map(),
      writeGrants: new Map(),
      activeModel,
      ...(pricing ? { pricing } : {}),
      done: Promise.resolve(),
      text: '',
    }
    state.turn = turn
    if (state.turnTimeoutMs && state.turnTimeoutMs > 0) {
      state.timeoutTimer = setTimeout(() => {
        void this.endTurn(state, 'timeout', `ACP turn timed out after ${state.turnTimeoutMs}ms`).then(settled => {
          if (!settled && state.turn === turn) state.connection.close()
        })
      }, state.turnTimeoutMs)
      state.timeoutTimer.unref?.()
    }
    turn.done = this.sendPrompt(state, turn, prompt)
      .then((res) => this.finishTurn(state, turn, res), (err: unknown) => this.finishTurn(state, turn, undefined, err))
  }

  private resolveTurnPricing(state: AcpSessionState) {
    const activeModel = state.model?.current ?? state.handle.appliedModel ?? state.handle.desiredModel ?? 'unknown'
    return { activeModel, pricing: this.usageAttribution?.resolvePricing?.(activeModel) ?? this.usageAttribution?.pricing }
  }

  private async sendPrompt(state: AcpSessionState, turn: AcpTurn, prompt: ContentBlock[]): Promise<PromptResponse> {
    const attr = this.usageAttribution
    const ticket = this.getUsage?.()?.begin({
      provider: attr?.provider ?? 'acp',
      sourceKind: attr?.sourceKind ?? 'subscription',
      program: attr?.program ?? this.id.replace(/^acp:/u, ''),
      model: turn.activeModel,
      context: { origin: 'owner', purpose: state.usagePurpose, session: state.handle.sessionId },
    })
    let response: PromptResponse | undefined
    let outcome: Parameters<UsageTicket['settle']>[0] = 'failed'
    try {
      response = await state.connection.agent.request('session/prompt', { sessionId: state.nativeSessionId, prompt })
      if (!promptResult.safeParse(response).success) {
        outcome = 'invalid'
        throw new Error('Missing or invalid ACP stop reason')
      }
      if (response.stopReason !== 'refusal') outcome = 'ok'
      return response
    } finally {
      const interrupted = turn.endedBy || state.disposed || response?.stopReason === 'cancelled'
      const rawReading = promptUsage(response)
      const reading: UsageReading = rawReading.kind === 'measured' && turn.pricing
        ? { ...rawReading, costUsd: usageCostUsd(turn.pricing, rawReading) }
        : rawReading
      ticket?.settle(interrupted ? 'interrupted' : outcome, reading)
    }
  }

  private finishTurn(state: AcpSessionState, turn: AcpTurn, response: PromptResponse | undefined, err?: unknown): void {
    const stopReason = response?.stopReason ?? null
    turn.controller.abort('turn finished')
    if (state.turn === turn) {
      state.turn = null
      clearTimeout(state.timeoutTimer)
    }
    if (turn.endedBy === 'steer') return
    if (turn.endedBy === 'abort') {
      this.push(state, { type: 'aborted', reason: turn.endReason ?? 'aborted' })
    } else if (turn.endedBy === 'timeout') {
      this.push(state, { type: 'error', code: 'timeout', message: turn.endReason ?? 'ACP turn timed out', fatal: true })
    } else if (stopReason === null) {
      if (state.closing) return
      const message = err instanceof Error ? err.message : String(err)
      this.push(state, { type: 'error', code: 'prompt_failed', message: `ACP prompt failed: ${message}`, fatal: true })
    } else if (stopReason === 'cancelled') {
      this.push(state, { type: 'aborted', reason: AGENT_CANCELLED_TURN })
    } else if (stopReason === 'refusal') {
      this.push(state, { type: 'error', code: 'refusal', message: 'agent refused to continue the turn', fatal: true })
    } else {
      const reading = promptUsage(response)
      const costUsd = reading.kind === 'measured' && turn.pricing
        ? usageCostUsd(turn.pricing, reading)
        : undefined
      this.push(state, {
        type: 'completed',
        text: turn.text,
        ...(reading.kind === 'measured' ? { usage: {
          inputTokens: reading.input, cachedInputTokens: reading.cached, outputTokens: reading.output,
          totalTokens: reading.input + reading.output,
          ...(costUsd !== undefined ? { costUsd } : {}),
        } } : {}),
        stopReason,
        nativeSessionId: state.handle.nativeSessionId,
      })
    }
  }

  /** Ends the in-flight turn cooperatively; resolves true once the agent reported the turn over. */
  private async endTurn(state: AcpSessionState, endedBy: TurnEnd, reason: string): Promise<boolean> {
    const turn = state.turn
    if (!turn) return true
    if (!turn.endedBy) {
      turn.endedBy = endedBy
      turn.endReason = reason
      turn.controller.abort(reason)
      clearTimeout(state.timeoutTimer)
      await Promise.allSettled([...turn.permissions])
      await new Promise<void>((resolve) => setImmediate(resolve))
      await state.connection.agent.notify('session/cancel', { sessionId: state.nativeSessionId }).catch(err => {
        process.stderr.write(`[supamec][acp-adapter] session/cancel notify failed (${this.id}): ${err instanceof Error ? err.message : String(err)}\n`)
      })
    }
    let timer: NodeJS.Timeout | undefined
    const settled = await Promise.race([
      turn.done.then(() => true),
      new Promise<false>((resolve) => {
        const grace = endedBy === 'steer' ? this.cancelGraceMs : Math.min(this.cancelGraceMs, state.turnTimeoutMs ?? Infinity)
        timer = setTimeout(() => resolve(false), grace)
        timer.unref?.()
      }),
    ])
    clearTimeout(timer)
    return settled
  }

  private async rpc<T>(label: string, send: (options: { cancellationSignal: AbortSignal; stopWaitingOnCancel: true }) => Promise<T>): Promise<T> {
    const deadline = AbortSignal.timeout(this.rpcTimeoutMs)
    try {
      return await send({ cancellationSignal: deadline, stopWaitingOnCancel: true })
    } catch (err) {
      if (deadline.aborted) throw new Error(`${label} timed out after ${this.rpcTimeoutMs}ms`, { cause: err })
      throw err
    }
  }

  private base(state: AcpSessionState): Pick<RuntimeEvent, 'sessionId' | 'runId' | 'runtimeId' | 'ts'> {
    return { sessionId: state.handle.sessionId, runId: state.handle.runId, runtimeId: this.id, ts: new Date().toISOString() }
  }

  private push(state: AcpSessionState, event: DistributiveOmit<RuntimeEvent, 'sessionId' | 'runId' | 'runtimeId' | 'ts'>): void {
    if (state.disposed) return
    state.queue.push({ ...this.base(state), ...event } as RuntimeEvent)
  }

  private requireSession(sessionId: string): AcpSessionState {
    const state = this.sessions.get(sessionId)
    if (!state || state.disposed) throw new Error(`ACP session not active: ${sessionId}`)
    return state
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | 'cancelled'> {
  if (signal.aborted) return Promise.resolve('cancelled')
  return new Promise((resolve) => {
    const onAbort = () => resolve('cancelled')
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then((value) => {
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    })
  })
}
