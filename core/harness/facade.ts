import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { HookBus } from '../hooks/bus.ts'
import type { MemoryRouter } from '../knowledge/memory-router.ts'
import type { McpClientHub } from '../mcp/client-hub.ts'
import type { ChatModelPort } from '../model/local-gateway.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { PluginRegistry } from '../plugins/sdk.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import {
  terminateProcessGroup,
  type RuntimeAdapter,
  type RuntimeRegistry,
  type RuntimeSessionHandle,
  type SandboxTier,
} from '../runtime/adapter.ts'
import type { SkillLoader } from '../skills/loader.ts'
import type { ToolRegistry } from '../tools/registry.ts'
import type { HarnessAgentLoop, HarnessLoopTool } from './agent-loop.ts'
import type { WorkspaceMode as WorkspaceModeV4 } from './agent-spec.ts'
import { TaskDagScheduler } from './dag-scheduler.ts'
import { createLcmTools, LcmContextManager } from './lcm.ts'
import { MailboxRouter } from './mailbox.ts'
import { SessionRunner } from './runner.ts'
import {
  EXTERNAL_CLI_RUNTIMES,
  extractCanonicalRuntimeId,
  INTERNAL_RUNTIMES,
  isExternalCliRuntime,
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
  type SharedTask,
  type WorkflowMode,
  type WorkspaceMode,
} from './schema.ts'
import { SessionSpawner } from './spawner.ts'
import type { AgentSpecSyncService } from './spec-sync.ts'
import { HarnessStore, sha256Hex, type WakeupQueueItem } from './store.ts'
import {
  defaultWorktreePreparer,
  FORBIDDEN_SHELL_TOOLS,
  HarnessPolicyError,
  type AddressingResolution,
  type CanonicalSseEvent,
  type CanonicalSseEventName,
  type HandoffInput,
  type HandoffResult,
  type HarnessCoreState,
  type HarnessEngineLike,
  type HarnessEngineOptions,
  type LaunchSessionInput,
  type OutboundDispatchResult,
  type PendingPolicyApproval,
  type ReadBoardResult,
  type RegisteredEngineTool,
  type RunWorkflowInput,
  type SessionProgressTracker,
  type SpawnInput,
  type SpawnResult,
  type StallDetectionReport,
  type StartRunInput,
  type WaitConditionInput,
  type WaitResult,
  type WorkflowStepOutcome,
} from './types.ts'
import { WorkflowExecutor } from './workflow.ts'

interface DeltaBufferEntry {
  runId: string
  sessionId: string
  channel: 'text' | 'reasoning'
  text: string
  lastEmitAt: number
  timer: NodeJS.Timeout | null
}

export class HarnessFacade implements HarnessEngineLike {
  readonly store: HarnessStore
  readonly bootEpoch: string
  readonly maxConcurrentSessions: number
  readonly stallThresholdMs: number
  readonly maxNoProgressPolls: number
  readonly memoryRouter?: MemoryRouter
  readonly specSync?: AgentSpecSyncService
  readonly policyGate?: UnifiedPolicyGate
  readonly hookBus?: HookBus
  readonly toolRegistry?: ToolRegistry
  readonly skillLoader?: SkillLoader
  readonly mcpClientHub?: McpClientHub
  readonly pluginRegistry?: PluginRegistry

  readonly spawner: SessionSpawner
  readonly runner: SessionRunner
  readonly mailbox: MailboxRouter
  readonly dagScheduler: TaskDagScheduler
  readonly workflowExecutor: WorkflowExecutor

  private readonly core: HarnessCoreState
  private readonly deltaBuffers = new Map<string, DeltaBufferEntry>()

  constructor(options: HarnessEngineOptions) {
    this.store = options.store
    this.bootEpoch = options.bootEpoch ?? `boot_${randomUUID()}`
    this.maxConcurrentSessions = Math.max(1, options.maxConcurrentSessions ?? 12)
    this.stallThresholdMs = Math.max(1, options.stallThresholdMs ?? 60_000)
    this.maxNoProgressPolls = Math.max(1, options.maxNoProgressPolls ?? 3)
    this.memoryRouter = options.memoryRouter
    this.specSync = options.specSync
    this.policyGate = options.policyGate
    this.hookBus = options.hookBus
    this.toolRegistry = options.toolRegistry
    this.skillLoader = options.skillLoader
    this.mcpClientHub = options.mcpClientHub
    this.pluginRegistry = options.pluginRegistry

    const nowMs = options.nowMs ?? (() => Date.now())
    const deltaThrottleMs = Math.max(1, options.deltaThrottleMs ?? 50)
    const wakeupCoalesceMs = Math.max(0, options.wakeupCoalesceMs ?? 500)

    const listeners = new Set<(event: HarnessEvent) => void>()
    const sseListeners = new Set<(event: CanonicalSseEvent) => void>()
    const progress = new Map<string, SessionProgressTracker>()
    const tools = new Map<string, RegisteredEngineTool>()
    const executions = new Map<string, Promise<void>>()
    const loops = new Map<string, HarnessAgentLoop>()
    const lcmManagers = new Map<string, LcmContextManager>()
    const runtimeHandles = new Map<string, RuntimeSessionHandle>()
    const launchingSessions = new Set<string>()
    const pendingApprovals = new Map<string, PendingPolicyApproval>()
    const approvedToolGrants = new Set<string>()
    const inflightSpawns = new Map<string, Promise<SpawnResult>>()
    const inflightHandoffs = new Map<string, Promise<HandoffResult>>()

    const runtimeRegistry: RuntimeRegistry | undefined = options.runtimeRegistry
    const modelPort: ChatModelPort | undefined = options.modelPort
    const remoteWorkspacePreparer = options.remoteWorkspacePreparer
    const worktreePreparer = options.worktreePreparer ?? defaultWorktreePreparer
    const outboundGate: OutboundGate | undefined = options.outboundGate

    const emitSseEvent = (ev: CanonicalSseEvent): void => {
      for (const listener of sseListeners) {
        try {
          listener(ev)
        } catch {
          // Listener failure must never crash harness state machine
        }
      }
    }

    const flushDeltaKey = (key: string): void => {
      const entry = this.deltaBuffers.get(key)
      if (!entry) return
      if (entry.timer) {
        clearTimeout(entry.timer)
        entry.timer = null
      }
      if (!entry.text) {
        this.deltaBuffers.delete(key)
        return
      }
      const text = entry.text
      entry.text = ''
      entry.lastEmitAt = nowMs()
      this.deltaBuffers.delete(key)
      emitSseEvent({
        event: 'session.delta',
        runId: entry.runId,
        sessionId: entry.sessionId,
        ephemeral: true,
        ts: entry.lastEmitAt,
        payload: {
          channel: entry.channel,
          delta: text,
        },
      })
    }

    const emitTransientDelta = (
      runId: string,
      sessionId: string,
      channel: 'text' | 'reasoning',
      delta: string,
    ): void => {
      if (!delta || core.closed) return
      const key = `${sessionId}\0${channel}`
      const now = nowMs()
      const existing = this.deltaBuffers.get(key)
      if (!existing) {
        // First delta or outside throttle window -> flush on next edge after collecting bursts cleanly
        const entry: DeltaBufferEntry = {
          runId,
          sessionId,
          channel,
          text: delta,
          lastEmitAt: 0,
          timer: null,
        }
        this.deltaBuffers.set(key, entry)
        const timer = setTimeout(() => flushDeltaKey(key), deltaThrottleMs)
        timer.unref?.()
        entry.timer = timer
        return
      }
      existing.text += delta
      if (!existing.timer) {
        const waitMs = Math.max(1, deltaThrottleMs - Math.max(0, now - existing.lastEmitAt))
        const timer = setTimeout(() => flushDeltaKey(key), waitMs)
        timer.unref?.()
        existing.timer = timer
      }
    }

    const flushDeltaBuffer = (sessionId?: string): void => {
      for (const [key, entry] of [...this.deltaBuffers.entries()]) {
        if (!sessionId || entry.sessionId === sessionId) {
          flushDeltaKey(key)
        }
      }
    }

    const emitAndRecordEvent: HarnessCoreState['emitAndRecordEvent'] = (input) => {
      const ev = this.store.appendEvent({
        runId: input.runId,
        sessionId: input.sessionId,
        kind: input.kind,
        taintTags: input.taintTags,
        payload: input.payload,
        artifactSha256: input.artifactSha256,
        nowMs: input.nowMs,
      })
      for (const listener of listeners) {
        try {
          listener(ev)
        } catch {
          // Event listener failure must never break harness state machine
        }
      }
      if (input.canonicalSse) {
        emitSseEvent({
          event: input.canonicalSse.event,
          runId: ev.runId,
          sessionId: ev.sessionId,
          seq: ev.seq,
          ts: ev.createdAt,
          payload: input.canonicalSse.payload ?? (
            ev.payload && typeof ev.payload === 'object' && !Array.isArray(ev.payload)
              ? (ev.payload as Record<string, unknown>)
              : {}
          ),
        })
      }
      return ev
    }

    const resolveRuntimeAdapter = (runtimeId: string): RuntimeAdapter | undefined => {
      if (!runtimeRegistry) return undefined
      const direct = runtimeRegistry.get(runtimeId)
      if (direct) return direct
      const normalized = runtimeId.trim().toLowerCase()
      const colonIdx = normalized.indexOf(':')
      if (colonIdx > 0 && colonIdx < normalized.length - 1) {
        const head = normalized.slice(0, colonIdx)
        if (!EXTERNAL_CLI_RUNTIMES.has(head) && head !== 'local') {
          return undefined
        }
      }
      const canonical = extractCanonicalRuntimeId(runtimeId)
      if (!canonical) return undefined
      const byCanonical = runtimeRegistry.get(canonical)
      if (byCanonical) return byCanonical
      if (canonical === 'opencode') {
        return runtimeRegistry.get('pty')
      }
      return undefined
    }

    const resolveSessionAllowedTools: HarnessCoreState['resolveSessionAllowedTools'] = (
      session,
      candidateToolNames,
      parentAllowedTools,
    ) => {
      let allowed = new Set<string>(candidateToolNames)
      if (parentAllowedTools) {
        const parentSet = new Set(parentAllowedTools)
        allowed = new Set([...allowed].filter((t) => parentSet.has(t)))
      }
      if (!session) return allowed

      const chain: HarnessSession[] = []
      const visited = new Set<string>()
      let cursor: HarnessSession | null = session
      while (cursor && !visited.has(cursor.sessionId)) {
        visited.add(cursor.sessionId)
        chain.unshift(cursor)
        cursor = cursor.parentSessionId ? this.store.getSession(cursor.parentSessionId) : null
      }

      for (const node of chain) {
        if (node.agentSpecId) {
          const spec = this.store.getAgentSpec(node.agentSpecId)
          if (spec) {
            if (spec.tools.length > 0 && !spec.tools.includes('*')) {
              const allowSet = new Set(spec.tools)
              allowed = new Set([...allowed].filter((t) => allowSet.has(t)))
            }
            if (spec.toolsDeny && spec.toolsDeny.length > 0) {
              const denySet = new Set(spec.toolsDeny)
              if (denySet.has('*')) {
                allowed.clear()
              } else {
                allowed = new Set([...allowed].filter((t) => !denySet.has(t)))
              }
            }
          }
        }
      }

      if (session.kind === 'helper' || session.role === 'helper') {
        allowed.delete('define_agent')
        allowed.delete('spawn')
      }
      return allowed
    }

    const core: HarnessCoreState = {
      store: this.store,
      bootEpoch: this.bootEpoch,
      maxConcurrentSessions: this.maxConcurrentSessions,
      stallThresholdMs: this.stallThresholdMs,
      maxNoProgressPolls: this.maxNoProgressPolls,
      wakeupCoalesceMs,
      deltaThrottleMs,
      nowMs,
      runtimeRegistry,
      modelPort,
      workBrainDir: options.workBrainDir,
      defaultLoopTools: options.defaultLoopTools,
      outboundGate,
      outboundExecutor: options.outboundExecutor,
      freezeRunOutboundIntents: options.freezeRunOutboundIntents,
      cancelRunHelpers: options.cancelRunHelpers,
      worktreePreparer,
      remoteWorkspacePreparer,
      terminateProcess: options.terminateProcess ?? ((pid, pgid) => terminateProcessGroup(pid, pgid)),
      runCanaryProbeOnSpawn: options.runCanaryProbeOnSpawn ?? true,
      memoryRouter: this.memoryRouter,
      specSync: this.specSync,
      policyGate: this.policyGate,
      hookBus: this.hookBus,
      toolRegistry: this.toolRegistry,
      skillLoader: this.skillLoader,
      mcpClientHub: this.mcpClientHub,
      pluginRegistry: this.pluginRegistry,
      egressBrokerSocketPath: options.egressBrokerSocketPath,
      sessionTokenSecret: options.sessionTokenSecret,
      coreMcpServerUrl: options.coreMcpServerUrl,
      enableStdioMcpMount: options.enableStdioMcpMount ?? existsSync(join(process.cwd(), 'core', 'mcp', 'stdio.ts')),
      mcpDbPath: options.mcpDbPath,
      mcpBrainsDir: options.mcpBrainsDir,
      listeners,
      sseListeners,
      progress,
      tools,
      executions,
      loops,
      lcmManagers,
      runtimeHandles,
      launchingSessions,
      pendingApprovals,
      approvedToolGrants,
      inflightSpawns,
      inflightHandoffs,
      closed: false,
      emitAndRecordEvent,
      emitSseEvent,
      emitTransientDelta,
      flushDeltaBuffer,
      maybeTransitionRunToWaiting: (runId, atMs = nowMs()) => {
        const run = this.store.getRun(runId)
        if (!run || run.state !== 'running') return
        const sessions = this.store.listSessions({ runId })
        if (sessions.length === 0) return
        if (sessions.some((s) => s.state === 'running')) return
        const anyBlocked = sessions.some((s) => s.state === 'blocked')
        const anyWaiting = sessions.some((s) => s.state === 'waiting')
        if (!anyWaiting && anyBlocked) return
        if (!anyWaiting) return
        const tasks = this.store.listTasks(runId)
        if (tasks.some((t) => t.status === 'open' || t.status === 'claimed')) return
        this.store.updateRunState(runId, 'waiting', { nowMs: atMs })
        emitSseEvent({
          event: 'run.state',
          runId,
          sessionId: null,
          ts: atMs,
          payload: { state: 'waiting' },
        })
      },
      recordProgress: (sessionId, signature) => {
        const now = nowMs()
        const existing = progress.get(sessionId)
        const nextSig = signature ?? `tick:${now}`
        if (existing && existing.lastSignature === nextSig) {
          existing.noProgressPolls += 1
          return
        }
        progress.set(sessionId, {
          lastProgressAt: now,
          lastSignature: nextSig,
          noProgressPolls: 0,
        })
      },
      assertKnownRuntimeId: (runtimeId) => {
        const trimmed = runtimeId.trim().toLowerCase()
        const canonical = extractCanonicalRuntimeId(runtimeId)
        if (!trimmed || (!INTERNAL_RUNTIMES.has(canonical) && !isExternalCliRuntime(runtimeId))) {
          throw new HarnessPolicyError(
            'sandbox_violation',
            'I7',
            `Unknown runtimeId '${runtimeId}': failing closed without local fallback`,
          )
        }
      },
      validateWorkspaceMode: (workspaceMode: WorkspaceMode | WorkspaceModeV4) => {
        if (workspaceMode === 'remote' && !remoteWorkspacePreparer) {
          throw new HarnessPolicyError(
            'sandbox_violation',
            'I7',
            `workspaceMode 'remote' is not configured; failing closed without local fallback`,
          )
        }
      },
      validateSandboxFloor: (runtimeId, sandboxTier) => {
        const canonical = extractCanonicalRuntimeId(runtimeId)
        if ((canonical === 'codex' || canonical === 'claude') && sandboxTier === 'srt') {
          throw new HarnessPolicyError(
            'sandbox_violation',
            'I7',
            `${runtimeId} must use native sandbox (seatbelt_ro/seatbelt_rw), never nested srt`,
          )
        }
        if ((canonical === 'pty' || canonical === 'opencode') && sandboxTier !== 'srt' && sandboxTier !== 'microvm' && sandboxTier !== 'ssh_remote') {
          throw new HarnessPolicyError(
            'sandbox_violation',
            'I7',
            `${runtimeId} requires srt (or microvm/ssh_remote) sandbox floor; got ${sandboxTier}`,
          )
        }
      },
      resolveRuntimeAdapter,
      resolveSessionAllowedTools,
    }
    this.core = core

    this.mailbox = new MailboxRouter(core)
    this.runner = new SessionRunner(core, this.mailbox)
    this.spawner = new SessionSpawner(core, this.runner)
    this.mailbox.bind({ runner: this.runner, spawner: this.spawner })
    this.dagScheduler = new TaskDagScheduler(core, this.mailbox)
    this.workflowExecutor = new WorkflowExecutor(core)
    this.workflowExecutor.bind(this)

    this.registerBuiltinLcmTools()
  }

  private registerBuiltinLcmTools(): void {
    for (const lcmTool of createLcmTools(this.store)) {
      this.registerTool({
        name: lcmTool.name,
        description: lcmTool.description,
        readOnly: true,
        execute: (args, ctx) => lcmTool.execute(args, ctx.sessionId),
      })
      if (this.toolRegistry && !this.toolRegistry.get(lcmTool.name)) {
        this.toolRegistry.register({
          name: lcmTool.name,
          description: lcmTool.description,
          inputSchema: lcmTool.inputSchema,
          readOnly: true,
          replay: 'safe',
          toolKind: 'read',
          execute: (args, ctx) =>
            lcmTool.execute(
              (args && typeof args === 'object' && !Array.isArray(args) ? args : {}) as Record<string, unknown>,
              ctx.sessionId,
            ),
        })
      }
    }
  }

  // ---- Runtime / Tool Helpers ----

  resolveRuntimeAdapter(runtimeId: string): RuntimeAdapter | undefined {
    return this.core.resolveRuntimeAdapter(runtimeId)
  }

  resolveSessionAllowedTools(
    session: HarnessSession | null,
    candidateToolNames: readonly string[],
    parentAllowedTools?: readonly string[],
  ): Set<string> {
    return this.core.resolveSessionAllowedTools(session, candidateToolNames, parentAllowedTools)
  }

  registerTool<I = Record<string, unknown>, O = unknown>(tool: RegisteredEngineTool<I, O>): void {
    const name = tool.name.trim()
    if (!name) throw new Error('Tool name must be non-empty')
    if (FORBIDDEN_SHELL_TOOLS.has(name.toLowerCase())) {
      throw new HarnessPolicyError(
        'workflow_shell_forbidden',
        'I7',
        `Cannot register forbidden bare-shell tool: ${name}`,
        'L4',
      )
    }
    this.core.tools.set(name, tool as RegisteredEngineTool)
  }

  getRegisteredTool(name: string): RegisteredEngineTool | undefined {
    return this.core.tools.get(name)
  }

  listRegisteredTools(): string[] {
    return [...this.core.tools.keys()].sort()
  }

  attachLoop(sessionId: string, loop: HarnessAgentLoop): void {
    this.core.loops.set(sessionId, loop)
  }

  attachRuntimeHandle(sessionId: string, handle: RuntimeSessionHandle): void {
    this.core.runtimeHandles.set(sessionId, handle)
  }

  getLcmManager(sessionId: string): LcmContextManager {
    let mgr = this.core.lcmManagers.get(sessionId)
    if (!mgr) {
      mgr = new LcmContextManager({
        store: this.store,
        sessionId,
        now: this.core.nowMs,
      })
      this.core.lcmManagers.set(sessionId, mgr)
    }
    return mgr
  }

  // ---- Subscriptions ----

  subscribeEvents(listener: (event: HarnessEvent) => void): () => void {
    this.core.listeners.add(listener)
    return () => {
      this.core.listeners.delete(listener)
    }
  }

  subscribeSseEvents(listener: (event: CanonicalSseEvent) => void): () => void {
    this.core.sseListeners.add(listener)
    return () => {
      this.core.sseListeners.delete(listener)
    }
  }

  subscribeStreamEvents(listener: (event: CanonicalSseEvent) => void): () => void {
    return this.subscribeSseEvents(listener)
  }

  // ---- Run Lifecycle ----

  startRun(input: StartRunInput): { run: HarnessRun; rootSession: HarnessSession | null } {
    const now = this.core.nowMs()
    const run = this.store.createRun({
      runId: input.runId,
      owner: input.owner,
      title: input.title,
      goal: input.goal ?? '',
      state: 'running',
      originStream: input.originStream ?? null,
      originRef: input.originRef ?? null,
      maxDepth: input.maxDepth ?? 2,
      maxChildren: input.maxChildren ?? 6,
      budgetTokens: input.budgetTokens ?? 100_000,
      nowMs: now,
    })

    this.core.emitAndRecordEvent({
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

    const activeGlobal = this.store.countActiveGlobalSessions()
    if (activeGlobal >= this.maxConcurrentSessions) {
      throw new HarnessPolicyError(
        'concurrency_exceeded',
        'I5',
        `Global active session cap (${this.maxConcurrentSessions}) reached`,
      )
    }

    const rs = input.rootSession
    const runtimeId = rs.runtimeId ?? 'internal'
    this.core.assertKnownRuntimeId(runtimeId)
    const workspaceMode: WorkspaceMode | WorkspaceModeV4 = rs.workspaceMode ?? 'inherit'
    this.core.validateWorkspaceMode(workspaceMode)
    const model = rs.model ?? 'Aiden/pro-gpt-6-astra'
    const providerCeiling = resolveProviderSensitivityCeiling(model, runtimeId, rs.providerCeiling)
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
    this.core.validateSandboxFloor(runtimeId, sandboxTier)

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

    const rootSession = this.store.createSession({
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
      cwd: rs.cwd ?? process.cwd(),
      sandboxTier,
      nativeSessionId: rs.nativeSessionId ?? null,
      bootEpoch: this.bootEpoch,
      taintTags,
      maxSensitivity: effectiveSens,
      sendMode: rs.sendMode ?? 'default',
      budgetTokens: rs.budgetTokens ?? run.budgetTokens,
      state: initialRootState,
      hasLiveExec: false,
      nowMs: now,
    })

    this.core.progress.set(rootSession.sessionId, {
      lastProgressAt: now,
      lastSignature: 'created',
      noProgressPolls: 0,
    })

    this.core.emitAndRecordEvent({
      runId: run.runId,
      sessionId: rootSession.sessionId,
      kind: 'session.started',
      taintTags: rootSession.taintTags,
      payload: {
        depth: 0,
        kind: rootSession.kind,
        role: rootSession.role,
        runtimeId: rootSession.runtimeId,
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

  defineAgent(
    input: Parameters<HarnessStore['upsertAgentSpec']>[0] & { runId?: string; sessionId?: string },
  ): AgentSpec {
    if (input.sessionId) {
      const caller = this.store.getSession(input.sessionId)
      if (caller && (caller.kind === 'helper' || caller.role === 'helper')) {
        throw new HarnessPolicyError(
          'privilege_escalation',
          'I4',
          `Ephemeral helper session '${caller.sessionId}' cannot create or modify AgentSpecs`,
        )
      }
    }
    const now = this.core.nowMs()
    const spec = this.store.upsertAgentSpec({ ...input, nowMs: now })
    const synced = this.specSync ? (this.specSync.syncDbToFile(spec.specId).spec ?? spec) : spec
    if (input.runId) {
      this.core.emitAndRecordEvent({
        runId: input.runId,
        sessionId: input.sessionId ?? null,
        kind: 'agent_spec.defined',
        payload: { specId: synced.specId, name: synced.name, role: synced.role, runtimeId: synced.runtimeId },
        nowMs: now,
      })
    }
    return synced
  }

  // ---- Delegated Module APIs ----

  spawn(input: SpawnInput): Promise<SpawnResult> {
    return this.spawner.spawn(input)
  }

  launchSession(sessionId: string, input: LaunchSessionInput): Promise<HarnessSession> {
    return this.runner.launchSession(sessionId, input)
  }

  resumeSession(
    sessionId: string,
    opts?: {
      prompt?: string
      systemPrompt?: string
      maxTurns?: number
      postResultToBoard?: boolean
      timeoutMs?: number
      onEvent?: (event: unknown) => void | Promise<void>
    },
  ): Promise<HarnessSession> {
    return this.runner.resumeSession(sessionId, opts)
  }

  resolvePendingApproval(
    sessionId: string,
    opts: { approved: boolean; approvalId?: string; reason?: string; resumeAfterApprove?: boolean },
  ): Promise<HarnessSession> {
    return this.runner.resolvePendingApproval(sessionId, opts)
  }

  listPendingApprovals(runId?: string): PendingPolicyApproval[] {
    return this.runner.listPendingApprovals(runId)
  }

  waitForSessionIdle(sessionId: string, timeoutMs = 30_000): Promise<boolean> {
    return this.runner.waitForSessionIdle(sessionId, timeoutMs)
  }

  shutdownActiveExecutions(reason = 'Engine shutdown'): Promise<void> {
    return this.runner.shutdownActiveExecutions(reason)
  }

  switchModel(input: {
    sessionId: string
    targetModel: string
    targetProviderCeiling?: ProviderCeiling
  }): HarnessSession {
    return this.runner.switchModel(input)
  }

  steerSession(
    sessionId: string,
    message: string,
    action: 'steer' | 'conclude_now' | 'rethink' | 'interrupt' = 'steer',
  ): Promise<HarnessSession> {
    return this.runner.steerSession(sessionId, message, action)
  }

  interruptSession(sessionId: string, reason = 'Interrupted by owner'): Promise<HarnessSession> {
    return this.runner.interruptSession(sessionId, reason)
  }

  killSession(
    sessionId: string,
    opts: { reason?: string; cascadeChildren?: boolean } = {},
  ): Promise<HarnessSession[]> {
    return this.runner.killSession(sessionId, opts)
  }

  stopRun(runId: string, reason = 'Stopped by owner'): Promise<{ run: HarnessRun; stoppedSessions: HarnessSession[] }> {
    return this.runner.stopRun(runId, reason)
  }

  recordProgress(sessionId: string, signature?: string): void {
    this.core.recordProgress(sessionId, signature)
  }

  recordNoProgressPoll(sessionId: string): void {
    const now = this.core.nowMs()
    const existing = this.core.progress.get(sessionId)
    if (!existing) {
      this.core.progress.set(sessionId, {
        lastProgressAt: now,
        lastSignature: 'initial',
        noProgressPolls: 1,
      })
      return
    }
    existing.noProgressPolls += 1
  }

  detectStalls(
    runId: string,
    opts: { stallThresholdMs?: number; maxNoProgressPolls?: number } = {},
  ): StallDetectionReport {
    return this.runner.detectStalls(runId, opts)
  }

  postBoard(input: {
    runId: string
    fromSessionId: string
    toSessionId?: string | null
    topic?: string
    body: string
    trustTag?: HarnessTrustTag
    taintTags?: readonly string[]
  }): ReturnType<HarnessStore['postBoardMessage']> {
    return this.mailbox.postBoard(input)
  }

  readBoard(input: {
    runId: string
    sessionId: string
    topic?: string
    sinceMs?: number
    unackedOnly?: boolean
    ack?: boolean
    limit?: number
  }): ReadBoardResult {
    return this.mailbox.readBoard(input)
  }

  enqueueWakeup(input: {
    targetSessionId: string
    sourceSessionId?: string | null
    priority?: number
    kind: string
    payload?: Record<string, unknown>
    dedupeKey?: string | null
  }): WakeupQueueItem {
    return this.mailbox.enqueueWakeup(input)
  }

  listPendingWakeups(targetSessionId?: string): WakeupQueueItem[] {
    return this.mailbox.listPendingWakeups(targetSessionId)
  }

  flushWakeups(targetSessionId?: string): Promise<number> {
    return this.mailbox.flushWakeups(targetSessionId)
  }

  wait(input: WaitConditionInput): Promise<WaitResult> {
    return this.mailbox.wait(input)
  }

  resolveAddressingTarget(input: {
    runId: string
    owner: string
    target: string
  }): AddressingResolution | null {
    return this.mailbox.resolveAddressingTarget(input)
  }

  handoffToAgent(input: HandoffInput): Promise<HandoffResult> {
    return this.mailbox.handoffToAgent(input)
  }

  createTask(input: {
    taskId?: string
    runId: string
    sessionId?: string
    title: string
    description?: string
    requiredRole?: string | null
    dependsOn?: readonly string[]
  }): SharedTask {
    return this.dagScheduler.createTask(input)
  }

  claimTask(input: {
    runId: string
    taskId: string
    sessionId: string
    expectedVersion?: number
  }): ReturnType<HarnessStore['claimTask']> {
    return this.dagScheduler.claimTask(input)
  }

  updateTask(input: {
    runId: string
    taskId: string
    sessionId?: string
    expectedVersion: number
    status?: SharedTask['status']
    resultSummary?: string | null
    claimedBySessionId?: string | null
  }): ReturnType<HarnessStore['updateTask']> {
    return this.dagScheduler.updateTask(input)
  }

  runWorkflow(input: RunWorkflowInput): Promise<{ mode: WorkflowMode; results: WorkflowStepOutcome[] }> {
    return this.workflowExecutor.runWorkflow(input)
  }

  // ---- Side-Effect Boundary (I2) & Write Gates (I6) ----

  async executeExternalAction(input: {
    runId: string
    sessionId: string
    actionKey: string
    payload: unknown
    idempotencyKey?: string
  }): Promise<OutboundDispatchResult> {
    const now = this.core.nowMs()
    const run = this.store.getRun(input.runId)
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
    const session = this.store.getSession(input.sessionId)
    if (!session || session.runId !== run.runId) {
      throw new HarnessPolicyError('not_found', 'I2', `Session not found in run: ${input.sessionId}`)
    }
    if (session.state === 'stopped') {
      throw new HarnessPolicyError('invalid_state', 'I2', 'Stopped session cannot dispatch external actions')
    }
    if (this.core.outboundGate && this.core.outboundGate.getStop(run.owner).stopped) {
      throw new HarnessPolicyError('outbox_frozen', 'I2', `Global OutboundGate is stopped for owner '${run.owner}'`)
    }

    const idempotencyKey =
      input.idempotencyKey?.trim() || `harness:${run.runId}:${session.sessionId}:${input.actionKey}`

    if (!this.core.outboundExecutor) {
      throw new HarnessPolicyError(
        'outbox_frozen',
        'I2',
        'No OutboundGate / OutboundExecutor configured; failing closed for irreversible external action',
      )
    }

    const result = await this.core.outboundExecutor(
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

    this.core.emitAndRecordEvent({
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

  checkWriteGate(input: {
    runId: string
    sessionId?: string
    targetPath: string
    gateKind?: HardWriteGateKind
    sourceTrustTag?: HarnessTrustTag
    ownerApproved?: boolean
  }): void {
    const now = this.core.nowMs()
    let gateKind: HardWriteGateKind | undefined = input.gateKind

    if (!gateKind) {
      const lowerPath = input.targetPath.toLowerCase()
      if (
        lowerPath.includes('soul.md') ||
        lowerPath.endsWith('/soul') ||
        lowerPath.includes('send-policy') ||
        lowerPath.includes('send_mode')
      ) {
        gateKind = 'soul_or_send_policy'
      } else if (input.sourceTrustTag === 'third_party_untrusted' && lowerPath.includes('rule')) {
        gateKind = 'third_party_rule_instruction'
      }
    }

    if (gateKind && !input.ownerApproved) {
      this.core.emitAndRecordEvent({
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

  recordReversibleWrite(input: {
    runId: string
    sessionId?: string
    targetPath: string
    content: string
    previousSha256?: string | null
    gateKind?: HardWriteGateKind
    sourceTrustTag?: HarnessTrustTag
    ownerApproved?: boolean
  }): HarnessEvent {
    this.checkWriteGate(input)
    const now = this.core.nowMs()
    const artifactSha256 = sha256Hex(input.content)
    return this.core.emitAndRecordEvent({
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
}
