import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { SendMode } from '../domain.ts'
import type { SandboxTier } from '../runtime/adapter.ts'
import {
  clampChildSendMode,
  isExternalCliRuntime,
  isSensitivityPermitted,
  mergeTaintTags,
  resolveProviderSensitivityCeiling,
  SANDBOX_PRIVILEGE_RANK,
  sensitivityFromTaintTags,
  type ForkMode,
  type HarnessRun,
  type HarnessSession,
  type SessionKind,
  type SharedTask,
  type SpawnSource,
  type WorkspaceMode,
  type WorkspaceModeV4,
} from './schema.ts'
import {
  HarnessPolicyError,
  type HarnessCoreState,
  type LaunchSessionInput,
  type SpawnInput,
  type SpawnResult,
} from './types.ts'

export interface SpawnerRunnerBridge {
  launchSession(sessionId: string, input: LaunchSessionInput): Promise<HarnessSession>
}

export class SessionSpawner {
  private readonly core: HarnessCoreState
  private readonly runner: SpawnerRunnerBridge

  constructor(core: HarnessCoreState, runner: SpawnerRunnerBridge) {
    this.core = core
    this.runner = runner
  }

  async spawn(input: SpawnInput): Promise<SpawnResult> {
    const run = this.core.store.getRun(input.runId)
    if (!run) {
      throw new HarnessPolicyError('not_found', 'I1', `Run not found: ${input.runId}`)
    }
    const requestId = input.requestId?.trim() || undefined
    if (requestId) {
      const inflightKey = `${run.owner}\0harness_spawn\0${requestId}`
      const active = this.core.inflightSpawns.get(inflightKey)
      if (active) {
        const res = await active
        return { ...res, deduplicated: true }
      }
      const p = this.executeSpawn(input, run, requestId)
      this.core.inflightSpawns.set(inflightKey, p)
      try {
        return await p
      } finally {
        if (this.core.inflightSpawns.get(inflightKey) === p) {
          this.core.inflightSpawns.delete(inflightKey)
        }
      }
    }
    return this.executeSpawn(input, run, undefined)
  }

  private async executeSpawn(
    input: SpawnInput,
    run: HarnessRun,
    requestId: string | undefined,
  ): Promise<SpawnResult> {
    const now = this.core.nowMs()
    const source: SpawnSource = input.source ?? 'agent'

    let priorPlannedSessionIds: string[] | undefined
    if (requestId) {
      const prior = this.core.store.getDurableRequest(run.owner, 'harness_spawn', requestId)
      if (prior && prior.status !== 'failed') {
        if (prior.responseJson) {
          try {
            const saved = JSON.parse(prior.responseJson) as { sessionIds?: string[]; taskIds?: string[] }
            const existingSessions = (saved.sessionIds ?? [])
              .map((id) => this.core.store.getSession(id))
              .filter((s): s is HarnessSession => Boolean(s))
            if (existingSessions.length > 0) {
              const existingTasks = (saved.taskIds ?? [])
                .map((id) => this.core.store.getTask(id))
                .filter((t): t is SharedTask => Boolean(t))
              return { sessions: existingSessions, tasks: existingTasks, deduplicated: true }
            }
            if (prior.status === 'in_flight' && Array.isArray(saved.sessionIds) && saved.sessionIds.length > 0) {
              priorPlannedSessionIds = saved.sessionIds
            }
          } catch {
            // Fall through on corrupt stored payload
          }
        }
        if (prior.status === 'in_flight' && prior.bootEpoch === this.core.bootEpoch) {
          throw new HarnessPolicyError(
            'invalid_state',
            'I1',
            `Spawn request '${requestId}' is already in_flight in boot epoch '${this.core.bootEpoch}'`,
          )
        }
      }
    }

    if (run.state === 'stopped' || run.outboxFrozen) {
      throw new HarnessPolicyError('invalid_state', 'I5', `Cannot spawn in stopped/frozen run: ${run.runId}`)
    }

    const parent = input.parentSessionId ? this.core.store.getSession(input.parentSessionId) : null
    if (input.parentSessionId && !parent) {
      throw new HarnessPolicyError('not_found', 'I1', `Parent session not found: ${input.parentSessionId}`)
    }
    if (parent && parent.runId !== run.runId) {
      throw new HarnessPolicyError('invalid_state', 'I1', 'Parent session belongs to a different run')
    }
    if (parent && parent.state === 'stopped') {
      throw new HarnessPolicyError('invalid_state', 'I1', 'Cannot spawn child under a stopped parent session')
    }
    if (parent && (parent.kind === 'helper' || parent.role === 'helper')) {
      throw new HarnessPolicyError(
        'privilege_escalation',
        'I4',
        `Ephemeral helper session '${parent.sessionId}' cannot spawn child sessions`,
      )
    }
    if (input.mode === 'fork' && !parent) {
      throw new HarnessPolicyError('invalid_state', 'I1', 'fork mode requires parentSessionId')
    }

    const spec = input.agentSpecId ? this.core.store.getAgentSpec(input.agentSpecId) : null
    if (input.agentSpecId && !spec) {
      throw new HarnessPolicyError('not_found', 'I1', `AgentSpec not found: ${input.agentSpecId}`)
    }

    const spawnCount =
      input.mode === 'n'
        ? Math.max(1, Math.floor(input.count ?? 1))
        : input.mode === 'tasks'
          ? Math.max(1, input.tasks?.length ?? input.count ?? 1)
          : 1

    const targetKind: SessionKind =
      input.kind ?? (input.role === 'helper' ? 'helper' : 'worker')
    if (targetKind === 'helper' && parent) {
      const activeHelpers = this.core.store.countConcurrentHelpers(parent.sessionId)
      if (activeHelpers + spawnCount > 4) {
        throw new HarnessPolicyError(
          'children_exceeded',
          'I1',
          `Concurrent ephemeral helper cap (4) exceeded for parent '${parent.sessionId}' (active=${activeHelpers}, requested=${spawnCount})`,
        )
      }
    }

    const depth = parent ? parent.depth + 1 : 0
    if (depth > run.maxDepth) {
      throw new HarnessPolicyError(
        'depth_exceeded',
        'I1',
        `Depth ${depth} exceeds run.maxDepth (${run.maxDepth})`,
      )
    }
    const existingChildren = this.core.store.countRunChildren(run.runId)
    if (parent && existingChildren + spawnCount > run.maxChildren) {
      throw new HarnessPolicyError(
        'children_exceeded',
        'I1',
        `Spawning ${spawnCount} children would exceed run.maxChildren (${run.maxChildren}, existing=${existingChildren})`,
      )
    }

    const activeGlobal = this.core.store.countActiveGlobalSessions()
    if (activeGlobal + spawnCount > this.core.maxConcurrentSessions) {
      throw new HarnessPolicyError(
        'concurrency_exceeded',
        'I5',
        `Global concurrency cap (${this.core.maxConcurrentSessions}) exceeded (active=${activeGlobal}, requested=${spawnCount})`,
      )
    }

    const targetRuntimeId = input.runtimeId ?? spec?.runtimeId ?? parent?.runtimeId ?? 'internal'
    this.core.assertKnownRuntimeId(targetRuntimeId)
    // R6: Honor spec.workspaceMode unless caller explicitly passed workspaceMode
    const workspaceMode: WorkspaceMode | WorkspaceModeV4 =
      input.workspaceMode ?? spec?.workspaceMode ?? 'inherit'
    this.core.validateWorkspaceMode(workspaceMode)
    const targetModel = input.model ?? spec?.model ?? parent?.model ?? 'Aiden/pro-gpt-6-astra'
    const targetProviderCeiling = resolveProviderSensitivityCeiling(
      targetModel,
      targetRuntimeId,
      input.providerCeiling,
    )

    const targetSandboxTier: SandboxTier =
      input.sandboxTier ??
      spec?.sandboxTier ??
      parent?.sandboxTier ??
      (isExternalCliRuntime(targetRuntimeId) ? 'seatbelt_ro' : 'seatbelt_rw')

    this.core.validateSandboxFloor(targetRuntimeId, targetSandboxTier)

    const plannedSessionIds =
      priorPlannedSessionIds && priorPlannedSessionIds.length === spawnCount
        ? priorPlannedSessionIds
        : Array.from({ length: spawnCount }, () => `sess_${randomUUID()}`)
    const createdTasks: SharedTask[] = []
    const createdSessions: HarnessSession[] = []
    if (requestId) {
      this.core.store.upsertDurableRequest({
        owner: run.owner,
        scope: 'harness_spawn',
        requestId,
        status: 'in_flight',
        bootEpoch: this.core.bootEpoch,
        runId: run.runId,
        sessionId: plannedSessionIds[0] ?? null,
        responseJson: JSON.stringify({ sessionIds: plannedSessionIds, taskIds: [] }),
        nowMs: now,
      })
    }

    try {
      if (this.core.runCanaryProbeOnSpawn && !input.skipCanaryProbe) {
        const adapter = this.core.resolveRuntimeAdapter(targetRuntimeId)
        if (adapter) {
          const probe = await adapter.probe({
            cwd: input.cwd ?? spec?.defaultCwd ?? parent?.cwd ?? process.cwd(),
            sandboxTier: targetSandboxTier,
          })
          if (!probe.available || !probe.canaryPassed) {
            throw new HarnessPolicyError(
              'sandbox_violation',
              'I7',
              `Sandbox probe failed for runtime ${targetRuntimeId}: ${probe.canaryDetail ?? 'unavailable'}`,
            )
          }
        }
      }

      if (input.sendMode === 'auto-60s' || spec?.sendMode === 'auto-60s') {
        throw new HarnessPolicyError('privilege_escalation', 'I4', "SendMode 'auto-60s' is globally disallowed")
      }

      if (parent && source !== 'owner_ui') {
        if (SANDBOX_PRIVILEGE_RANK[targetSandboxTier] > SANDBOX_PRIVILEGE_RANK[parent.sandboxTier]) {
          throw new HarnessPolicyError(
            'privilege_escalation',
            'I4',
            `Child sandboxTier '${targetSandboxTier}' exceeds parent '${parent.sandboxTier}'`,
          )
        }
        const requestedMaxSens = input.maxSensitivity ?? spec?.maxSensitivity
        if (requestedMaxSens !== undefined && !isSensitivityPermitted(requestedMaxSens, parent.maxSensitivity)) {
          throw new HarnessPolicyError(
            'privilege_escalation',
            'I4',
            `Child maxSensitivity '${requestedMaxSens}' exceeds parent '${parent.maxSensitivity}'`,
          )
        }
      }

      const requestedSendMode = input.sendMode ?? spec?.sendMode
      const childSendMode: SendMode = parent
        ? clampChildSendMode(requestedSendMode, parent.sendMode, source)
        : (requestedSendMode ?? 'default')

      const inheritedTags = parent ? parent.taintTags : []
      const combinedTaintTags = mergeTaintTags(inheritedTags, input.taintTags ?? [])
      const baseSensFloor =
        parent && source !== 'owner_ui'
          ? parent.maxSensitivity
          : (input.maxSensitivity ?? spec?.maxSensitivity ?? parent?.maxSensitivity ?? 'normal')
      const effectiveSensitivity = sensitivityFromTaintTags(combinedTaintTags, baseSensFloor)

      if (isExternalCliRuntime(targetRuntimeId) && effectiveSensitivity === 'l4') {
        this.core.emitAndRecordEvent({
          runId: run.runId,
          sessionId: parent?.sessionId ?? null,
          kind: 'security.loophole2_blocked',
          taintTags: combinedTaintTags,
          payload: {
            mode: input.mode,
            targetRuntimeId,
            targetModel,
            effectiveSensitivity,
          },
          nowMs: now,
        })
        throw new HarnessPolicyError(
          'taint_violation',
          'I3',
          `Loophole 2 blocked: cannot ${input.mode === 'fork' ? 'fork' : 'spawn'} L4-tainted context to external CLI runtime '${targetRuntimeId}'`,
          'L2',
        )
      }

      if (!isSensitivityPermitted(effectiveSensitivity, targetProviderCeiling)) {
        throw new HarnessPolicyError(
          'taint_violation',
          'I3',
          `Session sensitivity '${effectiveSensitivity}' exceeds target provider ceiling '${targetProviderCeiling}' (${targetModel})`,
          input.mode === 'fork' ? 'L2' : undefined,
        )
      }

      let perChildBudget = input.budgetTokens ?? spec?.budget?.maxTokens
      if (parent && source !== 'owner_ui') {
        const siblingAllocated = this.core.store
          .listChildSessions(parent.sessionId)
          .reduce((acc, c) => acc + c.budgetTokens, 0)
        const parentRemaining = Math.max(0, parent.budgetTokens - parent.usedTokens - siblingAllocated)
        if (perChildBudget !== undefined) {
          if (perChildBudget * spawnCount > parentRemaining) {
            throw new HarnessPolicyError(
              'budget_exceeded',
              'I4',
              `Requested child budget (${perChildBudget * spawnCount}) exceeds parent remaining budget (${parentRemaining})`,
            )
          }
        } else {
          perChildBudget = Math.floor(parentRemaining / spawnCount)
        }
      } else if (perChildBudget === undefined) {
        perChildBudget = Math.max(10_000, Math.floor(run.budgetTokens / Math.max(1, spawnCount)))
      }

      const baseCwd = resolve(input.cwd ?? spec?.defaultCwd ?? parent?.cwd ?? process.cwd())
      if (input.mode === 'tasks' && input.tasks && input.tasks.length > 0) {
        for (const t of input.tasks) {
          createdTasks.push(
            this.core.store.createTask({
              taskId: t.taskId,
              runId: run.runId,
              title: t.title,
              description: t.description,
              requiredRole: t.requiredRole ?? input.role ?? spec?.role ?? null,
              dependsOn: t.dependsOn,
              nowMs: now,
            }),
          )
        }
      }

      const explicitPrompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
      const shouldLaunch =
        input.autoStart === true || (input.autoStart !== false && explicitPrompt.length > 0)
      // P0-11: autoStart: false ALWAYS persists state: 'waiting' (never 'running'), fixing executeHandoff & stall alerts.
      const initialState: 'running' | 'waiting' = input.autoStart === false ? 'waiting' : 'running'

      if (shouldLaunch && run.state !== 'running') {
        this.core.store.updateRunState(run.runId, 'running', { nowMs: now })
        this.core.emitSseEvent({
          event: 'run.state',
          runId: run.runId,
          sessionId: null,
          ts: now,
          payload: { state: 'running' },
        })
      }

      for (let idx = 0; idx < spawnCount; idx++) {
        const sessionId = plannedSessionIds[idx]!
        let worktreePath: string | null = null
        let effectiveCwd = baseCwd
        if (workspaceMode === 'worktree') {
          const wt = this.core.worktreePreparer({
            repoCwd: baseCwd,
            sessionId,
            runId: run.runId,
          })
          worktreePath = wt.worktreePath
          effectiveCwd = wt.worktreePath
        } else if (workspaceMode === 'remote' && this.core.remoteWorkspacePreparer) {
          const rw = this.core.remoteWorkspacePreparer({
            repoCwd: baseCwd,
            sessionId,
            runId: run.runId,
          })
          worktreePath = rw.worktreePath
          effectiveCwd = rw.worktreePath
        }

        const taskForShard = input.mode === 'tasks' ? createdTasks[idx] : undefined
        let forkMode: ForkMode | null = null
        let resolvedNativeSessionId: string | null = input.nativeSessionId ?? null
        let forkSnapshotAudit = false
        let clonedTranscriptCount = 0
        let forkSummary = input.summary ?? (taskForShard ? `Assigned task: ${taskForShard.title}` : null)

        if (input.mode === 'fork' && parent) {
          if (!isExternalCliRuntime(targetRuntimeId)) {
            forkMode = 'transcript_clone'
          } else if (parent.nativeSessionId && parent.nativeSessionId.trim().length > 0) {
            forkMode = 'native'
            resolvedNativeSessionId = input.nativeSessionId ?? parent.nativeSessionId
          } else {
            forkMode = 'summary_snapshot'
            forkSnapshotAudit = true
            if (!forkSummary) {
              forkSummary = parent.summary ?? `Forked snapshot from ${parent.sessionId} (${parent.role})`
            }
          }
        }

        const sess = this.core.store.runInTransaction(() => {
          const created = this.core.store.createSession({
            sessionId,
            runId: run.runId,
            parentSessionId: parent?.sessionId ?? null,
            depth,
            agentSpecId: spec?.specId ?? null,
            kind: targetKind,
            runtimeId: targetRuntimeId,
            model: targetModel,
            providerCeiling: targetProviderCeiling,
            role: taskForShard?.requiredRole ?? input.role ?? spec?.role ?? parent?.role ?? 'worker',
            workspaceMode,
            cwd: effectiveCwd,
            worktreePath,
            sandboxTier: targetSandboxTier,
            nativeSessionId: resolvedNativeSessionId,
            bootEpoch: this.core.bootEpoch,
            taintTags: combinedTaintTags,
            maxSensitivity: effectiveSensitivity,
            sendMode: childSendMode,
            budgetTokens: perChildBudget,
            desiredPermission: spec?.workspacePermission ?? null,
            state: initialState,
            hasLiveExec: false,
            forkMode,
            summary: forkSummary,
            nowMs: now,
          })
          if (forkMode === 'transcript_clone' && parent) {
            const cloned = this.core.store.cloneTranscriptForFork(parent.sessionId, created.sessionId, {
              upToSeq: input.forkUpToSeq,
              nowMs: now,
            })
            clonedTranscriptCount = cloned.clonedMessages
          }
          return created
        })

        this.core.progress.set(sess.sessionId, {
          lastProgressAt: now,
          lastSignature: 'spawned',
          noProgressPolls: 0,
        })

        if (taskForShard) {
          this.core.store.claimTask({
            taskId: taskForShard.taskId,
            sessionId: sess.sessionId,
            expectedVersion: taskForShard.version,
            nowMs: now,
          })
        }

        this.core.emitAndRecordEvent({
          runId: run.runId,
          sessionId: sess.sessionId,
          kind: input.mode === 'fork' ? 'session.forked' : 'session.spawned',
          taintTags: sess.taintTags,
          payload: {
            mode: input.mode,
            kind: sess.kind,
            source,
            parentSessionId: parent?.sessionId ?? null,
            depth,
            runtimeId: sess.runtimeId,
            model: sess.model,
            workspaceMode: sess.workspaceMode,
            worktreePath: sess.worktreePath,
            sandboxTier: sess.sandboxTier,
            workspacePermission: spec?.workspacePermission ?? null,
            memoryScope: spec?.memoryScope ?? null,
            command: spec?.command ?? null,
            args: spec?.args ?? [],
            effort: spec?.effort ?? 'medium',
            egress: spec?.egress ?? null,
            sendMode: sess.sendMode,
            budgetTokens: sess.budgetTokens,
            forkMode,
            clonedTranscriptCount: forkMode === 'transcript_clone' ? clonedTranscriptCount : undefined,
            forkedFromNativeSessionId: input.mode === 'fork' ? parent?.nativeSessionId ?? null : undefined,
          },
          nowMs: now,
          canonicalSse: {
            event: 'session.created',
            payload: {
              sessionId: sess.sessionId,
              parentSessionId: sess.parentSessionId,
              role: sess.role,
              kind: sess.kind,
              state: sess.state,
              workspaceMode: sess.workspaceMode,
            },
          },
        })

        if (forkSnapshotAudit && parent) {
          this.core.emitAndRecordEvent({
            runId: run.runId,
            sessionId: sess.sessionId,
            kind: 'session.fork_snapshot',
            taintTags: sess.taintTags,
            payload: {
              parentSessionId: parent.sessionId,
              targetRuntimeId,
              forkMode: 'summary_snapshot',
              reason: 'Parent session had no nativeSessionId for external CLI fork; fell back to explicit audited summary_snapshot',
            },
            nowMs: now,
          })
        }

        if (this.core.hookBus) {
          void this.core.hookBus.emit('onSubagentSpawn', {
            runId: run.runId,
            sessionId: sess.sessionId,
            parentSessionId: sess.parentSessionId,
            role: sess.role,
            runtimeId: sess.runtimeId,
            state: sess.state,
          })
        }

        let finalSess = sess
        if (shouldLaunch) {
          const shardPrompt = taskForShard
            ? `${explicitPrompt ? `${explicitPrompt}\n\n` : ''}Task: ${taskForShard.title}${taskForShard.description ? `\n${taskForShard.description}` : ''}`
            : explicitPrompt
          const launchPrompt = shardPrompt || input.summary?.trim() || `Execute role: ${sess.role}`
          finalSess = await this.runner.launchSession(sess.sessionId, {
            prompt: launchPrompt,
            systemPrompt: input.systemPrompt,
            maxTurns: input.maxTurns ?? spec?.budget?.maxTurns,
            postResultToBoard: input.postResultToBoard,
            skipCanaryProbe: input.skipCanaryProbe,
            timeoutMs: input.timeoutMs ?? spec?.budget?.timeoutMs,
          })
        }

        createdSessions.push(finalSess)
      }

      const refreshedTasks = createdTasks.map((t) => this.core.store.getTask(t.taskId) ?? t)
      if (requestId) {
        this.core.store.upsertDurableRequest({
          owner: run.owner,
          scope: 'harness_spawn',
          requestId,
          status: 'completed',
          bootEpoch: this.core.bootEpoch,
          runId: run.runId,
          sessionId: createdSessions[0]?.sessionId ?? null,
          responseJson: JSON.stringify({
            sessionIds: createdSessions.map((s) => s.sessionId),
            taskIds: refreshedTasks.map((t) => t.taskId),
          }),
          nowMs: this.core.nowMs(),
        })
      }
      return {
        sessions: createdSessions,
        tasks: refreshedTasks,
      }
    } catch (error) {
      if (requestId) {
        const msg = error instanceof Error ? error.message : String(error)
        this.core.store.upsertDurableRequest({
          owner: run.owner,
          scope: 'harness_spawn',
          requestId,
          status: 'failed',
          bootEpoch: this.core.bootEpoch,
          runId: run.runId,
          errorMessage: msg.slice(0, 500),
          nowMs: this.core.nowMs(),
        })
      }
      throw error
    }
  }
}
