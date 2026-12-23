import { resolveEffectiveMemoryScope } from './agent-spec.ts'
import { dispatchSessionId, productSessionId } from '../sessions/memory.ts'
import { randomUUID } from 'node:crypto'
import { isTaskDependencySatisfied } from './store/sessions-and-tasks.ts'
import { configureSessionFinishContract } from './finish-contract.ts'
import { recordZeroCopyLcmForkAnchor } from './lcm-fork.ts'
import {
  extractStylePlaybookBody,
  readEffectiveStylePlaybook,
  sanitizeStylePlaybookBody,
  setSessionStylePlaybookState,
} from './runner/shared.ts'
import {
  isExternalCliRuntime,
  type HarnessRun,
  type HarnessSession,
  type SharedTask,
  type SpawnSource,
} from './schema.ts'
import {
  launchSpawnedChildSession,
  resolveAndValidateSpawnPolicy,
  resolveForkExecutionPlan,
} from './spawner-policy.ts'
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
    const key = input.requestId?.trim() || undefined
    const requestId = key && input.parentSessionId && (input.source ?? 'agent') === 'agent'
      ? JSON.stringify([input.parentSessionId, input.agentSpecId, key])
      : key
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
                .filter((t): t is NonNullable<typeof t> => Boolean(t))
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

    const plannedCount =
      input.mode === 'n'
        ? Math.max(1, Math.floor(input.count ?? 1))
        : input.mode === 'tasks'
          ? Math.max(1, input.tasks?.length ?? input.count ?? 1)
          : 1
    const plannedSessionIds =
      priorPlannedSessionIds && priorPlannedSessionIds.length === plannedCount
        ? priorPlannedSessionIds
        : Array.from({ length: plannedCount }, () => `sess_${randomUUID()}`)
    const createdTasks: SharedTask[] = []
    const createdSessions: HarnessSession[] = []
    let allocatedSliceTokens = 0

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
      const policy = await resolveAndValidateSpawnPolicy({
        core: this.core,
        run,
        parent,
        input,
        source,
        now,
      })
      const {
        spec,
        baseCwd,
        spawnCount,
        targetKind,
        depth,
        targetRuntimeId,
        workspaceMode,
        targetModel,
        targetProviderCeiling,
        targetSandboxTier,
        childAutonomy,
        combinedTaintTags,
        effectiveSensitivity,
        parentHoldsSlice,
        perChildBudget,
        totalSliceBudget,
      } = policy

      if (!parentHoldsSlice) {
        const cas = this.core.store.allocateBudgetSlice(run.runId, totalSliceBudget, {
          nowMs: now,
          allowOwnerOverride: source === 'owner_ui',
        })
        if (!cas.ok) {
          throw new HarnessPolicyError(
            'budget_exceeded',
            'I4',
            `Requested budget slice (${totalSliceBudget}) exceeds run remaining budget (${cas.budgetTokensRemaining})`,
          )
        }
        allocatedSliceTokens = cas.allocatedTokens
      }

      if (input.mode === 'tasks' && input.tasks?.length) {
        createdTasks.push(...this.core.store.createTasks(input.tasks.map(task => ({
          taskId: task.taskId,
          runId: run.runId,
          title: task.title,
          description: task.description,
          requiredRole: task.requiredRole ?? input.role ?? spec?.role ?? null,
          dependsOn: task.dependsOn,
          requiresVerification: task.requiresVerification,
          nowMs: now,
        }))))
      }

      const explicitPrompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
      const shouldLaunch =
        input.autoStart === true || (input.autoStart !== false && explicitPrompt.length > 0)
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
          const wt = this.core.worktreePreparer({ repoCwd: baseCwd, sessionId, runId: run.runId })
          worktreePath = wt.worktreePath
          effectiveCwd = wt.worktreePath
        } else if (workspaceMode === 'remote' && this.core.remoteWorkspacePreparer) {
          const rw = this.core.remoteWorkspacePreparer({ repoCwd: baseCwd, sessionId, runId: run.runId })
          worktreePath = rw.worktreePath
          effectiveCwd = rw.worktreePath
        }

        const taskForShard = input.mode === 'tasks' ? createdTasks[idx] : undefined
        const taskHasUnmetDeps = Boolean(
          taskForShard &&
          taskForShard.dependsOn.some((depId) => {
            const dep = this.core.store.getTask(depId)
            return dep?.runId !== run.runId || !isTaskDependencySatisfied(dep)
          }),
        )
        const shardInitialState: 'running' | 'waiting' = taskHasUnmetDeps ? 'waiting' : initialState
        const initialSummary = input.summary ?? (taskForShard ? `Assigned task: ${taskForShard.title}` : null)
        let clonedTranscriptCount = 0
        const {
          forkMode,
          resolvedNativeSessionId,
          forkSnapshotAudit,
          forkSummary,
          useZeroCopyLcmFork,
        } = resolveForkExecutionPlan({
          input,
          parent,
          targetRuntimeId,
          initialSummary,
        })

        const { created: sess, focus } = this.core.store.runInTransaction(() => {
          const explicitWorkspace = source === 'owner_ui' && Boolean(input.cwd?.trim())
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
            autonomy: childAutonomy,
            budgetTokens: perChildBudget,
            desiredPermission: input.readOnly ? 'read_only' : spec?.workspacePermission ?? null,
            state: shardInitialState,
            hasLiveExec: false,
            forkMode,
            summary: forkSummary,
            nowMs: now,
          }, spec)
          const focus = dispatchSessionId({
            run, session: created, explicitWorkspace, worktreeSessionId: input.worktreeSessionId,
            resolveStreamSession: this.core.resolveStreamSession,
          })
          if (input.worktreeSessionId && focus !== input.worktreeSessionId) {
            throw new HarnessPolicyError('invalid_state', 'I1', 'Worktree session changed during dispatch')
          }
          if (forkMode && parent && (parent.agentSpecId !== created.agentSpecId
            || (focus !== undefined && focus !== productSessionId(this.core.store, parent)))) {
            throw new HarnessPolicyError('invalid_state', 'I1', 'Cannot fork history across memory scopes')
          }
          if (forkMode === 'transcript_clone' && parent) {
            const cloned = this.core.store.cloneTranscriptForFork(parent.sessionId, created.sessionId, {
              upToSeq: input.forkUpToSeq,
              nowMs: now,
            })
            clonedTranscriptCount = cloned.clonedMessages
          }
          if (taskForShard) {
            const assignment = { runId: run.runId, taskId: taskForShard.taskId, sessionId, nowMs: now }
            if (taskHasUnmetDeps) {
              this.core.store.orchestration.reserveDispatch({ ...assignment, owner: run.owner })
            } else {
              const claim = this.core.store.claimTask({ ...assignment, expectedVersion: taskForShard.version })
              if (!claim.claimed) throw new HarnessPolicyError('invalid_state', 'I1', claim.reason ?? 'Task claim failed')
            }
          }
          return { created, focus }
        })

        if (useZeroCopyLcmFork && parent) {
          recordZeroCopyLcmForkAnchor(this.core, parent, sess.sessionId, { upToSeq: input.forkUpToSeq, nowMs: now })
        }

        const sessDenySet = new Set<string>(input.toolsDeny ?? [])
        if (input.readOnly === true) sessDenySet.add('__READ_ONLY__')
        if (sessDenySet.size > 0) this.core.sessionToolsDeny.set(sess.sessionId, sessDenySet)

        this.core.progress.set(sess.sessionId, { lastProgressAt: now, lastSignature: 'spawned', noProgressPolls: 0 })

        if (input.outputSchema) {
          configureSessionFinishContract(this.core, sess.sessionId, {
            outputSchema: input.outputSchema,
            strict: input.strictOutputSchema !== false,
            taskId: taskForShard?.taskId ?? input.assignedTaskId,
          })
        }

        const explicitPlaybook = sanitizeStylePlaybookBody((input as { stylePlaybook?: string }).stylePlaybook)
        const promptPlaybook = extractStylePlaybookBody(input.systemPrompt) || extractStylePlaybookBody(spec?.systemPrompt)
        const { scope } = resolveEffectiveMemoryScope(spec?.memoryScope, { isExternal: isExternalCliRuntime(targetRuntimeId) })
        const resolvedPlaybook = scope === 'none' || scope === 'run' ? undefined :
          explicitPlaybook || promptPlaybook || readEffectiveStylePlaybook(this.core, {
            allowPrivateBrain: scope === 'owner' && spec?.maxSensitivity === 'l4' && effectiveSensitivity === 'l4' && targetProviderCeiling === 'l4',
          }) || undefined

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
            workspacePermission: sess.desiredPermission,
            memoryScope: spec?.memoryScope ?? null,
            productSessionId: focus,
            command: spec?.command ?? null,
            args: spec?.args ?? [],
            effort: spec?.effort ?? 'medium',
            egress: spec?.egress ?? null,
            autonomy: sess.autonomy,
            budgetTokens: sess.budgetTokens,
            forkMode,
            zeroCopyLcm: useZeroCopyLcmFork || undefined,
            ...(resolvedPlaybook ? { stylePlaybook: resolvedPlaybook } : {}),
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

        this.core.store.markSessionBudgetSliced(sess.sessionId, now, parentHoldsSlice ? 'parent' : 'run')
        if (resolvedPlaybook) {
          setSessionStylePlaybookState(this.core, sess.sessionId, {
            stylePlaybook: resolvedPlaybook,
            launchedDirectlyBySpawner: false,
          })
        }
        let finalSess = sess
        if (shouldLaunch && !taskHasUnmetDeps) {
          finalSess = await launchSpawnedChildSession({
            core: this.core,
            launchSession: (sid, launchReq) => this.runner.launchSession(sid, launchReq),
            run,
            sess,
            spec,
            input,
            taskForShard,
            explicitPrompt,
            resolvedPlaybook,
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
      return { sessions: createdSessions, tasks: refreshedTasks }
    } catch (error) {
      if (allocatedSliceTokens > 0) {
        const persistedInCall = this.core.store
          .listSessions({ runId: run.runId })
          .filter((s) => plannedSessionIds.includes(s.sessionId))
          .reduce((acc, s) => acc + s.budgetTokens, 0)
        const uncreatedSliceTokens = Math.max(0, allocatedSliceTokens - persistedInCall)
        if (uncreatedSliceTokens > 0) {
          this.core.store.returnUnusedBudget(run.runId, uncreatedSliceTokens, this.core.nowMs())
        }
      }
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
