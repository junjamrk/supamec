import {
  client,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type ClientConnection,
  type ContentBlock,
  type InitializeResponse,
  type NewSessionResponse,
  type SessionConfigOption,
  type SessionModeState,
} from '@agentclientprotocol/sdk'
import { spawn, type ChildProcess } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import {
  CANCELLED_PERMISSION,
  chooseSessionMode,
  mapSessionUpdate,
  matchModelValue,
  modeControl,
  modelControl,
  readTextWithinRoot,
  selectPermissionOutcome,
  toAcpMcpServers,
  writeTextWithinRoot,
} from './acp-adapter/protocol.ts'
import type { AcpRuntimeAdapterOptions, AcpSessionState, AcpTurn, SpawnProcessFn, TurnEnd } from './acp-adapter/types.ts'
import {
  AsyncEventQueue,
  normalizeWorkspacePermission,
  terminateProcessGroup,
  type RuntimeAdapter,
  type RuntimeCapabilities,
  type RuntimeEvent,
  type RuntimePermissionRequest,
  type RuntimeProbeInput,
  type RuntimeProbeResult,
  type RuntimeSessionHandle,
  type RuntimeStartInput,
  type RuntimeSteerInput,
  type RuntimeSwitchModelResult,
  type SandboxTier,
} from './adapter.ts'
import { assertSensitivityAllowed, defaultBinaryResolver, sanitizeChildEnv, type SandboxBinaryResolver } from './sandbox.ts'
import { RuntimeSandboxError } from './sandbox-error.ts'

export type { AcpAgentConfig, AcpRuntimeAdapterOptions, SpawnProcessFn } from './acp-adapter/types.ts'

/** Tiers are bookkeeping here: the agent's own sandbox and the session worktree are the boundary. */
const ACP_TIERS: readonly SandboxTier[] = Object.freeze(['seatbelt_ro', 'seatbelt_egress', 'seatbelt_rw'])
const IDENTITY_ENV_KEYS: readonly string[] = Object.freeze(['USER', 'LOGNAME', 'SHELL'])
const READ_ONLY_REFUSED_KINDS: readonly string[] = Object.freeze(['edit', 'delete', 'move'])
const STDERR_TAIL_CHARS = 2_000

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
  private readonly mode: string | undefined
  private readonly rpcTimeoutMs: number
  private readonly cancelGraceMs: number
  private readonly spawnFn: SpawnProcessFn
  private readonly binaryResolver: SandboxBinaryResolver
  private readonly sessions = new Map<string, AcpSessionState>()

  constructor(opts: AcpRuntimeAdapterOptions = {}) {
    this.id = opts.id ?? 'acp'
    this.command = opts.command
    this.args = opts.args ?? []
    this.env = opts.env ?? {}
    this.mode = opts.mode
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? 30_000
    this.cancelGraceMs = opts.cancelGraceMs ?? 10_000
    this.spawnFn = opts.spawnFn ?? ((cmd, args, options) => spawn(cmd, args, options))
    this.binaryResolver = opts.binaryResolver ?? defaultBinaryResolver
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

  async probe(input: RuntimeProbeInput = {}): Promise<RuntimeProbeResult> {
    const resolved = this.command ? this.binaryResolver(this.command, input.env ?? process.env) : null
    return {
      available: Boolean(resolved),
      missingDependencies: resolved ? [] : [this.command ?? 'acp agent command'],
      canaryPassed: Boolean(resolved),
      canaryDetail: resolved ? `ACP agent at ${resolved}` : 'ACP agent command is not configured or not on PATH',
      supportedTiers: resolved ? [...ACP_TIERS] : [],
    }
  }

  async start(input: RuntimeStartInput): Promise<RuntimeSessionHandle> {
    assertSensitivityAllowed(this.id, input.sandboxTier, input.maxSensitivity)
    if (!ACP_TIERS.includes(input.sandboxTier)) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId: this.id,
        tier: input.sandboxTier,
        detail: `ACP agents run in their own sandbox; tier ${input.sandboxTier} is not supported`,
      })
    }
    const command = input.command ?? this.command
    if (!command || !this.binaryResolver(command, input.baseEnv ?? process.env)) {
      throw new RuntimeSandboxError('missing_dependency', {
        runtimeId: this.id,
        tier: input.sandboxTier,
        detail: command ? `ACP agent command not found: ${command}` : 'ACP agent has no command configured',
      })
    }
    const permission = normalizeWorkspacePermission(input.workspacePermission)
      ?? (input.sandboxTier === 'seatbelt_ro' ? 'read_only' : undefined)
    const readOnly = permission === 'read_only'
    const root = input.worktreePath ?? input.cwd
    const child = this.spawnFn(command, [...this.args, ...(input.args ?? []), ...(input.commandArgs ?? [])], {
      cwd: root,
      env: this.buildEnv(input),
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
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

    let stderrTail = ''
    let state: AcpSessionState | undefined
    const connection = this.connect(child, () => state, input, readOnly)
    state = {
      handle,
      child,
      connection,
      queue: new AsyncEventQueue<RuntimeEvent>(),
      root,
      nativeSessionId: input.nativeSessionId ?? '',
      replaying: false,
      model: null,
      turn: null,
      turnTimeoutMs: input.timeoutMs ?? input.budget?.timeoutMs,
      closing: false,
      disposed: false,
      exited: false,
    }
    const session = state
    this.sessions.set(input.sessionId, session)
    child.stdin?.on('error', () => undefined)
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL_CHARS)
    })
    child.on('error', (err) => {
      this.push(session, { type: 'error', code: 'spawn_error', message: err.message, fatal: true })
    })
    child.on('close', (code, signal) => {
      session.exited = true
      connection.close()
      if (!session.closing && session.turn) {
        const tail = stderrTail.trim()
        this.push(session, {
          type: 'error',
          code: 'agent_exited',
          message: `ACP agent exited mid-turn (code=${String(code)})${tail ? `: ${tail.slice(-500)}` : ''}`,
          fatal: true,
        })
      }
      this.push(session, { type: 'exited', exitCode: code, signal })
      session.queue.close()
    })

    try {
      const prompt = await this.openSession(session, input, permission)
      this.push(session, { type: 'started', pid: handle.pid, pgid: handle.pgid, nativeSessionId: session.nativeSessionId })
      this.runTurn(session, prompt)
      return handle
    } catch (err) {
      await this.dispose(handle)
      const tail = stderrTail.trim()
      const message = err instanceof Error ? err.message : String(err)
      throw new Error(`ACP agent '${this.id}' failed to start: ${message}${tail ? ` (stderr: ${tail.slice(-500)})` : ''}`, { cause: err })
    }
  }

  async steer(handle: RuntimeSessionHandle, input: RuntimeSteerInput): Promise<void> {
    const state = this.requireSession(handle.sessionId)
    if (state.turn && !(await this.endTurn(state, 'steer', 'steered'))) {
      throw new Error(`ACP agent '${this.id}' did not acknowledge cancellation; cannot steer`)
    }
    if (state.closing || state.disposed) return
    const prefix = input.action === 'conclude_now' ? '[Conclude now] ' : input.action === 'rethink' ? '[Rethink] ' : ''
    this.push(state, { type: 'steered', message: input.message })
    this.runTurn(state, [{ type: 'text', text: `${prefix}${input.message}` }])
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
    if (!control || !value || typeof control.via !== 'object') {
      return { status: 'unsupported', desiredModel: model, ...(control ? { appliedModel: control.current } : {}) }
    }
    const configId = control.via.configId
    const res = await this.rpc('session/set_config_option', (options) => state.connection.agent.request(
      'session/set_config_option', { sessionId: state.nativeSessionId, configId, value }, options,
    ))
    state.model = modelControl(res.configOptions) ?? { ...control, current: value }
    handle.desiredModel = model
    handle.appliedModel = value
    this.push(state, { type: 'model_switched', model: value, status: 'applied', evidence: 'acp_set_config_option' })
    return { status: 'applied', desiredModel: model, appliedModel: value, evidence: 'acp_set_config_option' }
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
    input: RuntimeStartInput,
    readOnly: boolean,
  ): ClientConnection {
    if (!child.stdin || !child.stdout) throw new Error('ACP agent was spawned without stdio pipes')
    const owned = (sessionId: string): AcpSessionState => {
      const state = current()
      if (!state || state.disposed || sessionId !== state.nativeSessionId) throw RequestError.invalidParams({ sessionId }, 'Unknown session')
      return state
    }
    const app = client({ name: 'supamec' })
      .onRequest('session/request_permission', async ({ params, signal }) => {
        const state = owned(params.sessionId)
        const turn = state.turn
        const cancelled = AbortSignal.any([signal, state.connection.signal, ...(turn ? [turn.controller.signal] : [])])
        if (cancelled.aborted || state.closing) return CANCELLED_PERMISSION
        const tool = params.toolCall
        const kind = tool.kind ?? 'other'
        if (readOnly && READ_ONLY_REFUSED_KINDS.includes(kind)) return selectPermissionOutcome(params.options, 'reject')
        if (!input.permissionBridge) return selectPermissionOutcome(params.options, 'reject')
        const request: RuntimePermissionRequest = {
          nativeSessionId: params.sessionId,
          toolCallId: tool.toolCallId,
          title: tool.title || tool.name || tool.toolCallId,
          kind,
          ...(tool.name ? { name: tool.name } : {}),
          rawInput: tool.rawInput,
          locations: (tool.locations ?? []).map((l) => (typeof l.line === 'number' ? { path: l.path, line: l.line } : { path: l.path })),
        }
        const answer = raceAbort(input.permissionBridge(request, cancelled).catch(() => 'reject' as const), cancelled)
        turn?.permissions.add(answer)
        const decision = await answer
        turn?.permissions.delete(answer)
        return decision === 'cancelled' ? CANCELLED_PERMISSION : selectPermissionOutcome(params.options, decision)
      })
      .onRequest('fs/read_text_file', ({ params }) => ({ content: readTextWithinRoot(owned(params.sessionId).root, params) }))
      .onNotification('session/update', ({ params }) => {
        const state = current()
        if (!state || state.disposed || state.replaying || params.sessionId !== state.nativeSessionId) return
        const update = params.update
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text' && state.turn) state.turn.text += update.content.text
        if (update.sessionUpdate === 'usage_update') state.handle.usedTokens = update.used
        if (update.sessionUpdate === 'config_option_update') state.model = modelControl(update.configOptions)
        for (const event of mapSessionUpdate(update, this.base(state))) state.queue.push(event)
      })
    if (!readOnly) {
      app.onRequest('fs/write_text_file', ({ params }) => {
        writeTextWithinRoot(owned(params.sessionId).root, params.path, params.content)
        return {}
      })
    }
    const stream = ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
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
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: permission !== 'read_only' } },
      clientInfo: { name: 'supamec', version: '0.1.0' },
    }, options))
    if (init.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(`agent speaks ACP protocol ${String(init.protocolVersion)}, expected ${PROTOCOL_VERSION}`)
    }
    const caps = init.agentCapabilities ?? {}
    const mcpServers = toAcpMcpServers(input.mcpServers, caps.mcpCapabilities ?? undefined)
    const systemPrompt = input.systemPrompt?.trim()
    const spec = systemPrompt && caps.sessionCapabilities?.systemPrompt
      ? { mode: 'append' as const, content: [{ type: 'text' as const, text: systemPrompt }] }
      : undefined

    let opened: { modes?: SessionModeState | null; configOptions?: SessionConfigOption[] | null }
    let promptPrefix = ''
    if (input.nativeSessionId && caps.loadSession) {
      state.replaying = true
      try {
        opened = await this.rpc('session/load', (options) => agent.request('session/load', {
          sessionId: state.nativeSessionId, cwd: state.root, mcpServers,
        }, options))
      } finally {
        state.replaying = false
      }
    } else if (input.nativeSessionId && caps.sessionCapabilities?.resume) {
      opened = await this.rpc('session/resume', (options) => agent.request('session/resume', {
        sessionId: state.nativeSessionId, cwd: state.root, mcpServers, ...(spec ? { systemPrompt: spec } : {}),
      }, options))
    } else {
      const created: NewSessionResponse = await this.rpc('session/new', (options) => agent.request('session/new', {
        cwd: state.root, mcpServers, ...(spec ? { systemPrompt: spec } : {}),
      }, options))
      state.nativeSessionId = created.sessionId
      opened = created
      if (systemPrompt && !spec) promptPrefix = `${systemPrompt}\n\n`
    }
    state.handle.nativeSessionId = state.nativeSessionId

    const mode = modeControl(opened.modes, opened.configOptions)
    if (mode) {
      const choice = chooseSessionMode(mode.current, mode.available, permission, this.mode)
      if (choice.change && mode.via === 'mode') {
        await this.rpc('session/set_mode', (options) => agent.request('session/set_mode', { sessionId: state.nativeSessionId, modeId: choice.modeId }, options))
      } else if (choice.change && typeof mode.via === 'object') {
        const configId = mode.via.configId
        const res = await this.rpc('session/set_config_option', (options) => agent.request('session/set_config_option', {
          sessionId: state.nativeSessionId, configId, value: choice.modeId,
        }, options))
        opened = { ...opened, configOptions: res.configOptions }
      }
    }

    state.model = modelControl(opened.configOptions)
    const wanted = input.model && state.model ? matchModelValue(state.model.available, input.model) : undefined
    if (wanted && state.model && wanted !== state.model.current && typeof state.model.via === 'object') {
      const configId = state.model.via.configId
      const res = await this.rpc('session/set_config_option', (options) => agent.request('session/set_config_option', {
        sessionId: state.nativeSessionId, configId, value: wanted,
      }, options))
      state.model = modelControl(res.configOptions) ?? { ...state.model, current: wanted }
    }
    state.handle.appliedModel = state.model?.current
    return [{ type: 'text', text: `${promptPrefix}${input.prompt}` }]
  }

  private runTurn(state: AcpSessionState, prompt: ContentBlock[]): void {
    const turn: AcpTurn = { controller: new AbortController(), permissions: new Set(), done: Promise.resolve(), text: '' }
    state.turn = turn
    if (state.turnTimeoutMs && state.turnTimeoutMs > 0) {
      state.timeoutTimer = setTimeout(() => {
        void this.endTurn(state, 'timeout', `ACP turn timed out after ${state.turnTimeoutMs}ms`)
      }, state.turnTimeoutMs)
      state.timeoutTimer.unref?.()
    }
    turn.done = state.connection.agent
      .request('session/prompt', { sessionId: state.nativeSessionId, prompt })
      .then((res) => this.finishTurn(state, turn, res.stopReason), (err: unknown) => this.finishTurn(state, turn, null, err))
  }

  private finishTurn(state: AcpSessionState, turn: AcpTurn, stopReason: string | null, err?: unknown): void {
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
      this.push(state, { type: 'aborted', reason: 'agent cancelled the turn' })
    } else if (stopReason === 'refusal') {
      this.push(state, { type: 'error', code: 'refusal', message: 'agent refused to continue the turn', fatal: true })
    } else {
      this.push(state, {
        type: 'completed',
        text: turn.text,
        stopReason,
        nativeSessionId: state.nativeSessionId,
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
      await state.connection.agent.notify('session/cancel', { sessionId: state.nativeSessionId }).catch(() => undefined)
    }
    let timer: NodeJS.Timeout | undefined
    const settled = await Promise.race([
      turn.done.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), this.cancelGraceMs)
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
