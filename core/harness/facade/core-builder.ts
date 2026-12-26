import { HELPER_STRIPPED_TOOLS } from '../../tools/registry.ts'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  terminateProcessGroup,
  type RuntimeAdapter,
  type RuntimeRegistry,
  type RuntimeSessionHandle,
} from '../../runtime/adapter.ts'
import { canonicalizePath } from '../../runtime/sandbox/env.ts'
import { ACP_TIERS, isAcpAdapterId } from '../../runtime/types.ts'
import { isChiefSpec } from '../chief-spec.ts'
import { SKILL_READING_TOOLS } from '../skill-access.ts'
import { isWorktree } from '../checkpoint-tree.ts'
import { isDefaultChiefTool, usesDefaultChiefTools } from '../chief-spec.ts'
import { repositoryTestCommand } from '../host-checks.ts'
import type { AgentSpec, WorkspaceMode as WorkspaceModeV4 } from '../agent-spec.ts'
import { LaunchQueue } from '../launch-queue.ts'
import { createLcmTools } from '../lcm/tools.ts'
import { namesNoAgent } from '../agent-binding.ts'
import { getStoreDb } from '../run-controls.ts'
import {
  EXTERNAL_CLI_RUNTIMES,
  extractCanonicalRuntimeId,
  resolveProviderSensitivityCeiling,
  INTERNAL_RUNTIMES,
  isExternalCliRuntime,
  type HarnessEvent,
  type HarnessSession,
  type WorkspaceMode,
} from '../schema.ts'
import type { HarnessStore } from '../store.ts'
import {
  defaultWorktreePreparer,
  HarnessPolicyError,
  type CanonicalSseEvent,
  type HandoffResult,
  type HarnessCoreState,
  type HarnessEngineOptions,
  type RegisteredEngineTool,
  type SessionProgressTracker,
  type SpawnResult,
} from '../types.ts'

export interface DeltaBufferEntry {
  runId: string
  sessionId: string
  channel: 'text' | 'reasoning'
  text: string
  lastEmitAt: number
  timer: NodeJS.Timeout | null
}

export function createHarnessCoreState(
  options: HarnessEngineOptions,
  bootEpoch: string,
  maxConcurrentSessions: number,
  stallThresholdMs: number,
  maxNoProgressPolls: number,
  deltaBuffers: Map<string, DeltaBufferEntry>,
): HarnessCoreState {
  const store = options.store
  const nowMs = options.nowMs ?? (() => Date.now())
  const deltaThrottleMs = Math.max(1, options.deltaThrottleMs ?? 50)
  const wakeupCoalesceMs = Math.max(0, options.wakeupCoalesceMs ?? 500)

  const listeners = new Set<(event: HarnessEvent) => void>()
  const sseListeners = new Set<(event: CanonicalSseEvent) => void>()
  const progress = new Map<string, SessionProgressTracker>()
  const tools = new Map<string, RegisteredEngineTool>()
  const executions = new Map<string, Promise<void>>()
  const runtimeHandles = new Map<string, RuntimeSessionHandle>()
  const launchingSessions = new Set<string>()
  const approvalWaiters: HarnessCoreState['approvalWaiters'] = new Map()
  const sessionToolsDeny = new Map<string, Set<string>>()
  const inflightSpawns = new Map<string, Promise<SpawnResult>>()
  const inflightHandoffs = new Map<string, Promise<HandoffResult>>()

  const runtimeRegistry: RuntimeRegistry | undefined = options.runtimeRegistry
  const remoteWorkspacePreparer = options.remoteWorkspacePreparer
  const worktreePreparer = options.worktreePreparer ?? defaultWorktreePreparer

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
    const entry = deltaBuffers.get(key)
    if (!entry) return
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    if (!entry.text) {
      deltaBuffers.delete(key)
      return
    }
    const text = entry.text
    entry.text = ''
    entry.lastEmitAt = nowMs()
    deltaBuffers.delete(key)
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
    const existing = deltaBuffers.get(key)
    if (!existing) {
      const entry: DeltaBufferEntry = {
        runId,
        sessionId,
        channel,
        text: delta,
        lastEmitAt: 0,
        timer: null,
      }
      deltaBuffers.set(key, entry)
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
    for (const [key, entry] of [...deltaBuffers.entries()]) {
      if (!sessionId || entry.sessionId === sessionId) {
        flushDeltaKey(key)
      }
    }
  }

  const emitAndRecordEvent: HarnessCoreState['emitAndRecordEvent'] = (input) => {
    const ev = store.appendEvent({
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
    // A named ACP agent is a destination. Its absence never selects the generic ACP adapter.
    const normalized = runtimeId.trim().toLowerCase()
    if (normalized.startsWith('acp:')) return undefined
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

  const agentFor: HarnessCoreState['agentFor'] = stored =>
    namesNoAgent(stored.runtimeId) ? options.agentFor?.({ runtimeId: stored.runtimeId, model: stored.model }) : stored

  const matchesToolPattern = (toolName: string, pattern: string): boolean => {
    if (pattern === '*') return true
    if (pattern.endsWith('*')) {
      return toolName.startsWith(pattern.slice(0, -1))
    }
    return toolName === pattern
  }

  const resolveSessionAllowedTools: HarnessCoreState['resolveSessionAllowedTools'] = (
    session,
    candidateToolNames,
    parentAllowedTools,
  ) => {
    let allowed = new Set<string>(candidateToolNames)
    if (parentAllowedTools) {
      allowed = new Set([...allowed].filter((t) => parentAllowedTools.some((p) => matchesToolPattern(t, p))))
    }
    if (!session) return allowed

    const chain: HarnessSession[] = []
    const visited = new Set<string>()
    let cursor: HarnessSession | null = session
    while (cursor && !visited.has(cursor.sessionId)) {
      visited.add(cursor.sessionId)
      chain.unshift(cursor)
      cursor = cursor.parentSessionId ? store.getSession(cursor.parentSessionId) : null
    }

    for (const node of chain) {
      const denyOverrides = sessionToolsDeny.get(node.sessionId)
      if (denyOverrides && denyOverrides.size > 0) {
        if (denyOverrides.has('*')) {
          allowed.clear()
        } else {
          allowed = new Set(
            [...allowed].filter((t) => ![...denyOverrides].some((p) => p !== '__READ_ONLY__' && matchesToolPattern(t, p))),
          )
        }
        if (denyOverrides.has('__READ_ONLY__')) {
          for (const writeName of ['write_file', 'edit_file', 'apply_patch', 'git_commit', 'git_push', 'create_draft', 'submit_draft', 'execute_external_action', 'record_reversible_write', 'define_agent', 'spawn', 'harness_spawn', 'invoke_subagent', 'send_message', 'run_workflow', 'task_create', 'task_claim', 'task_update', 'switch_model']) {
            allowed.delete(writeName)
          }
        }
      }
      let pinned: AgentSpec | null
      try { pinned = store.executionSpec(node) } catch { return new Set() }
      if (pinned) {
        const live = store.getAgentSpec(pinned.specId)
        if (!live?.enabled || pinned.specId !== node.agentSpecId || live.owner !== store.getRun(node.runId)?.owner) return new Set()
        for (const spec of [pinned, live]) {
          if (usesDefaultChiefTools(spec)) {
            allowed = new Set([...allowed].filter((t) => isDefaultChiefTool(options.toolRegistry?.get(t), spec)))
          } else if (spec.tools.length > 0 && !spec.tools.includes('*')) {
            allowed = new Set([...allowed].filter((t) => spec.tools.some((p) => matchesToolPattern(t, p))))
          }
          const toolsDeny = spec.toolsDeny
          if (toolsDeny && toolsDeny.length > 0) {
            if (toolsDeny.includes('*')) {
              allowed.clear()
            } else {
              allowed = new Set(
                [...allowed].filter((t) => !toolsDeny.some((p) => matchesToolPattern(t, p))),
              )
            }
          }
        }
        const loader = options.skillLoader
        const grants = pinned.skills
        if (loader && grants?.length) {
          // A workspace change can remove a skill, but cannot lift its tool restrictions.
          const active = loader.namesForWorkspace(grants, node.cwd)
          for (const tool of allowed) {
            if (SKILL_READING_TOOLS.includes(tool)) continue
            if (!loader.isToolAllowed(tool, grants) || !loader.isToolAllowed(tool, active)) allowed.delete(tool)
          }
        }
      }
    }

    if (session.parentSessionId || session.depth || session.kind === 'helper' || session.role === 'helper') {
      for (const name of HELPER_STRIPPED_TOOLS) allowed.delete(name)
    }
    return allowed
  }

  const core: HarnessCoreState = {
    store,
    bootEpoch,
    maxConcurrentSessions,
    stallThresholdMs,
    maxNoProgressPolls,
    wakeupCoalesceMs,
    deltaThrottleMs,
    nowMs,
    runtimeRegistry,
    workBrainDir: options.workBrainDir,
    outboundGate: options.outboundGate,
    freezeRunOutboundIntents: options.freezeRunOutboundIntents,
    cancelRunHelpers: options.cancelRunHelpers,
    resolveCwd: ({ owner, cwd, defaultCwd, parentCwd }) => {
      const selected = [cwd, defaultCwd, parentCwd].find(path => path?.trim())
      if (selected) return resolve(selected)
      const workspace = options.workspace
      if (!workspace) return process.cwd()
      if (workspace.owner !== owner) {
        throw new HarnessPolicyError('sandbox_violation', 'I7', 'No workspace configured for this owner')
      }
      const root = workspace.root()
      // Core creates stateDir/workspace even when the CLI was started in a checkout.
      if (!root || (workspace.stateDir && root === join(workspace.stateDir, 'workspace'))) {
        const cli = process.cwd()
        if (isWorktree(cli) && cli !== canonicalizePath(homedir())) return cli
      }
      if (!root) throw new HarnessPolicyError('invalid_state', 'I1', 'Choose a workspace before starting a session')
      return resolve(root)
    },
    worktreePreparer,
    remoteWorkspacePreparer,
    codingExecutor: { testCommand: repositoryTestCommand, ...options.codingExecutor },
    terminateProcess: options.terminateProcess ?? ((pid, pgid) => terminateProcessGroup(pid, pgid)),
    runCanaryProbeOnSpawn: options.runCanaryProbeOnSpawn ?? true,
    memoryRouter: options.memoryRouter,
    dualBrain: options.dualBrain ?? options.memoryRouter?.dualBrain,
    appStore: options.appStore,
    resolveStreamSession: options.resolveStreamSession,
    egressBroker: options.egressBroker,
    specSync: options.specSync,
    policyGate: options.policyGate,
    hookBus: options.hookBus,
    toolRegistry: options.toolRegistry,
    skillLoader: options.skillLoader,
    mcpClientHub: options.mcpClientHub,
    egressBrokerSocketPath: options.egressBrokerSocketPath,
    loopbackProxyPort: options.loopbackProxyPort,
    caCertPath: options.caCertPath,
    sessionTokenSecret: options.sessionTokenSecret,
    get coreMcpServerUrl() { return options.coreMcpServerUrl },
    agentReadCeiling: options.agentReadCeiling,
    mcpDbPath: options.mcpDbPath,
    mcpBrainsDir: options.mcpBrainsDir,
    onLearningSignal: options.onLearningSignal,
    chiefContinuation: options.chiefContinuation,
    listeners,
    sseListeners,
    progress,
    tools,
    executions,
    runtimeHandles,
    launchingSessions,
    approvalWaiters,
    sessionToolsDeny,
    inflightSpawns,
    inflightHandoffs,
    launchQueue: new LaunchQueue({ db: getStoreDb(options), sessionToolsDeny }),
    sessionRetryCounts: new Map(),
    activeToolCalls: new Map(),
    finishContracts: new Map(),
    sessionStyles: new Map(),
    closed: false,
    emitAndRecordEvent,
    emitSseEvent,
    emitTransientDelta,
    flushDeltaBuffer,
    maybeTransitionRunToWaiting: (runId, atMs = nowMs()) => {
      const run = store.getRun(runId)
      if (!run || run.state !== 'running') return
      const sessions = store.listSessions({ runId })
      if (sessions.length === 0) return
      if (sessions.some((s) => s.state === 'running')) return
      const anyBlocked = sessions.some((s) => s.state === 'blocked')
      const anyWaiting = sessions.some((s) => s.state === 'waiting')
      if (!anyWaiting && anyBlocked) return
      if (!anyWaiting) return
      const tasks = store.listTasks(runId)
      if (tasks.some((t) => t.status === 'open' || t.status === 'claimed' || t.status === 'ready_for_verification')) return
      store.updateRunState(runId, 'waiting', { nowMs: atMs })
      emitSseEvent({
        event: 'run.state',
        runId,
        sessionId: null,
        ts: atMs,
        payload: { state: 'waiting' },
      })
    },
    recordProgress: (sessionId, signature) => {
      if (typeof signature === 'string' && signature.startsWith('heartbeat:')) {
        return
      }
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
      const adapterId = resolveRuntimeAdapter(runtimeId)?.id ?? canonical
      if ((isAcpAdapterId(adapterId) && !ACP_TIERS.includes(sandboxTier))
        || ((canonical === 'codex' || canonical === 'claude') && sandboxTier === 'srt')) {
        throw new HarnessPolicyError('sandbox_violation', 'I7', `${runtimeId} does not support sandbox tier ${sandboxTier}`)
      }
      if ((canonical === 'pty' || canonical === 'opencode') && sandboxTier !== 'srt' && sandboxTier !== 'seatbelt_egress' && sandboxTier !== 'microvm' && sandboxTier !== 'ssh_remote') {
        throw new HarnessPolicyError(
          'sandbox_violation',
          'I7',
          `${runtimeId} requires srt/seatbelt_egress (or microvm/ssh_remote) sandbox floor; got ${sandboxTier}`,
        )
      }
    },
    resolveRuntimeAdapter,
    agentFor,
    sessionAdapter: (session) => {
      const agent = namesNoAgent(session.runtimeId) && session.role === 'chief_coordinator' ? undefined : agentFor(session)
      return agent && resolveRuntimeAdapter(agent.runtimeId)
    },
    ceilingFor: (runtimeId, model, requested) => {
      const allowed = isAcpAdapterId(resolveRuntimeAdapter(runtimeId)?.id ?? extractCanonicalRuntimeId(runtimeId))
        ? options.agentReadCeiling?.(runtimeId) : undefined
      if (allowed === 'l4') return requested ?? allowed
      return resolveProviderSensitivityCeiling(model, runtimeId, requested ?? allowed, store.packRegistry?.allFirstPartyModelPrefixes())
    },
    resolveSessionAllowedTools,
  }
  return core
}

export function registerBuiltinLcmToolsOnFacade(
  store: HarnessStore,
  registerTool: (tool: RegisteredEngineTool) => void,
  toolRegistry?: HarnessEngineOptions['toolRegistry'],
): void {
  for (const lcmTool of createLcmTools(store)) {
    registerTool({
      name: lcmTool.name,
      description: lcmTool.description,
      readOnly: true,
      execute: (args, ctx) => lcmTool.execute(args, ctx.sessionId),
    })
    if (toolRegistry && !toolRegistry.get(lcmTool.name)) {
      toolRegistry.register({
        name: lcmTool.name,
        description: lcmTool.description,
        inputSchema: lcmTool.inputSchema,
        readOnly: true,
        replay: 'safe',
        toolKind: 'read',
        source: 'harness',
        category: 'read',
        defaultPolicy: 'always_allow',
        sandboxRequirement: 'in_process_safe',
        execute: (args, ctx) =>
          lcmTool.execute(
            (args && typeof args === 'object' && !Array.isArray(args) ? args : {}) as Record<string, unknown>,
            ctx.sessionId,
          ),
      })
    }
  }
}
