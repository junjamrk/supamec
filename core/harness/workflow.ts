import {
  canReadSessionText,
  delegationActor,
  refuseDispatch,
  refuseTextDelivery,
} from './delegation-guard.ts'
import {
  configureSessionFinishContract,
  getSessionFinishedOutput,
  isSessionBlockedByUnmetFinishContract,
} from './finish-contract.ts'
import { WITHHELD_RESULT, type HarnessRun, type HarnessSession, type SpawnSource } from './schema.ts'
import {
  FORBIDDEN_SHELL_TOOLS,
  HarnessPolicyError,
  type EngineToolInvocationContext,
  type HarnessCoreState,
  type HarnessEngineLike,
  type RegisteredEngineTool,
  type RunWorkflowInput,
  type RunWorkflowResult,
  type WorkflowAgentStepSpec,
  type WorkflowStepOutcome,
} from './types.ts'

export class WorkflowExecutor {
  private readonly core: HarnessCoreState
  private engine?: HarnessEngineLike

  constructor(core: HarnessCoreState) {
    this.core = core
  }

  bind(engine: HarnessEngineLike): void {
    this.engine = engine
  }

  async runWorkflow(input: RunWorkflowInput): Promise<RunWorkflowResult> {
    const now = this.core.nowMs()
    const run = this.core.store.getRun(input.runId)
    if (!run) {
      throw new HarnessPolicyError('not_found', 'I7', `Run not found: ${input.runId}`)
    }
    if (run.state === 'stopped') {
      throw new HarnessPolicyError('invalid_state', 'I5', `Cannot run workflow in stopped run: ${input.runId}`)
    }
    if (!this.engine) {
      throw new HarnessPolicyError('invalid_state', 'I7', 'WorkflowExecutor not bound to HarnessEngine')
    }
    const engine = this.engine

    const session = input.sessionId ? this.core.store.getSession(input.sessionId) : null
    const allToolNames = new Set<string>([
      ...this.core.tools.keys(),
      ...(this.core.toolRegistry ? this.core.toolRegistry.list().map((t) => t.name) : []),
    ])
    const allowedSet = this.core.resolveSessionAllowedTools(session, [...allToolNames])

    // Loophole 4 + P0-7: validate every step strictly resolves to an allowed registered tool or authorized stateful agent handle
    for (let i = 0; i < input.steps.length; i++) {
      const step = input.steps[i]!
      if (step.agent && step.tool) {
        throw new HarnessPolicyError('invalid_state', 'I7', `Workflow step ${i} cannot specify both tool and agent`)
      }
      if (step.agent) {
        const handle = step.agent.handle.trim()
        if (!handle || /[;|&`$\n]/.test(handle)) {
          throw new HarnessPolicyError('invalid_state', 'I7', `Invalid workflow agent handle at step ${i}`)
        }
        if (session && (session.kind === 'helper' || session.role === 'helper' || (!allowedSet.has('spawn') && !allowedSet.has('run_workflow')))) {
          this.core.emitAndRecordEvent({
            runId: input.runId,
            sessionId: input.sessionId ?? null,
            kind: 'security.loophole4_blocked',
            taintTags: session.taintTags,
            payload: { stepIndex: i, tool: `agent:${handle}`, reason: 'agent_step_not_authorized' },
            nowMs: now,
          })
          throw new HarnessPolicyError(
            'privilege_escalation',
            'I4',
            `Workflow agent step '${handle}' is outside allowed orchestration privileges for session '${session.sessionId}'`,
            'L4',
          )
        }
        continue
      }

      const toolName = (step.tool ?? '').trim()
      const lower = toolName.toLowerCase()
      if (
        !toolName ||
        FORBIDDEN_SHELL_TOOLS.has(lower) ||
        lower.startsWith('shell:') ||
        lower.startsWith('bash:') ||
        lower.startsWith('sh:') ||
        /[;|&`$\n]/.test(toolName)
      ) {
        this.core.emitAndRecordEvent({
          runId: input.runId,
          sessionId: input.sessionId ?? null,
          kind: 'security.loophole4_blocked',
          payload: { stepIndex: i, tool: step.tool ?? '', reason: 'bare_shell_forbidden' },
          nowMs: now,
        })
        throw new HarnessPolicyError(
          'workflow_shell_forbidden',
          'I7',
          `Loophole 4 blocked: workflow step '${step.tool ?? ''}' cannot spawn bare shells or arbitrary commands`,
          'L4',
        )
      }

      const hasEngineTool = this.core.tools.has(toolName)
      const hasRegistryTool = Boolean(this.core.toolRegistry?.get(toolName))
      if (!hasEngineTool && !hasRegistryTool) {
        this.core.emitAndRecordEvent({
          runId: input.runId,
          sessionId: input.sessionId ?? null,
          kind: 'security.loophole4_blocked',
          payload: { stepIndex: i, tool: toolName, reason: 'unregistered_tool' },
          nowMs: now,
        })
        throw new HarnessPolicyError(
          'tool_not_registered',
          'I7',
          `Loophole 4 blocked: workflow tool '${toolName}' is not a registered engine tool`,
          'L4',
        )
      }

      if (session && !allowedSet.has(toolName)) {
        this.core.emitAndRecordEvent({
          runId: input.runId,
          sessionId: input.sessionId ?? null,
          kind: 'security.loophole4_blocked',
          taintTags: session.taintTags,
          payload: { stepIndex: i, tool: toolName, reason: 'tool_not_in_session_allowlist' },
          nowMs: now,
        })
        throw new HarnessPolicyError(
          'privilege_escalation',
          'I4',
          `Workflow tool '${toolName}' is outside allowed tools for session '${session.sessionId}'`,
          'L4',
        )
      }
    }

    const source: SpawnSource = input.source ?? 'agent'
    const isAgentTurn = input.isAgentTurn ?? (source !== 'owner_ui')
    const agentHandles = new Map<string, string>(Object.entries(input.handles ?? {}))
    const stepOutputsById = new Map<string, unknown>()
    // Every step session this workflow touched, and whether its outcome went back in this call's own reply.
    const heldSteps: string[] = []
    const reportedSteps = new Set<string>()
    const ctx: EngineToolInvocationContext = {
      engine,
      runId: input.runId,
      sessionId: input.sessionId,
      source,
      isAgentTurn,
    }

    const executeToolStep = async (
      toolName: string,
      args: Record<string, unknown>,
      stepCtx: EngineToolInvocationContext,
      stepIndex: number,
      branchSessions?: Set<string>,
    ): Promise<unknown> => {
      this.assertRequestAlive(input.signal)
      if (stepCtx.abortSignal?.aborted) {
        throw new Error('Workflow branch aborted due to sibling failure')
      }
      const latestSession = input.sessionId ? this.core.store.getSession(input.sessionId) : session
      await this.evaluateStepGates(run, latestSession, toolName, args, stepIndex)

      const engineTool: RegisteredEngineTool | undefined = this.core.tools.get(toolName)
      const started = this.core.nowMs()
      let output: unknown
      if (engineTool) {
        output = await engineTool.execute(args, stepCtx)
      } else if (this.core.toolRegistry) {
        output = await this.core.toolRegistry.invoke(toolName, args, {
          owner: run.owner,
          runId: run.runId,
          sessionId: input.sessionId,
          cwd: latestSession?.worktreePath ?? latestSession?.cwd,
          policyGate: this.core.policyGate,
          hookBus: this.core.hookBus,
          allowedTools: [...allowedSet],
          source,
          taintTags: latestSession?.taintTags ?? [],
        })
      } else {
        throw new HarnessPolicyError('tool_not_registered', 'I7', `Tool not registered: ${toolName}`, 'L4')
      }

      if (branchSessions && output && typeof output === 'object') {
        const maybeSessions = (output as { sessions?: Array<{ sessionId?: string }> }).sessions
        if (Array.isArray(maybeSessions)) {
          for (const s of maybeSessions) {
            if (typeof s?.sessionId === 'string') branchSessions.add(s.sessionId)
          }
        }
      }

      if (this.core.hookBus && engineTool) {
        await this.core.hookBus.emit('afterToolCall', {
          toolName,
          args,
          result: output,
          durationMs: Math.max(0, this.core.nowMs() - started),
          owner: run.owner,
          sessionId: input.sessionId,
          runId: run.runId,
        })
      }
      return output
    }

    const executeAgentStep = async (
      agentSpec: WorkflowAgentStepSpec,
      prevOutput: unknown,
      stepCtx: EngineToolInvocationContext,
      stepIndex: number,
      branchSessions?: Set<string>,
    ): Promise<{ output: unknown; sessionId: string; reusedSession: boolean }> => {
      if (stepCtx.abortSignal?.aborted) {
        throw new Error('Workflow agent branch aborted due to sibling failure')
      }
      this.assertRequestAlive(input.signal)
      const handle = agentSpec.handle.trim()
      const resolvedPrompt = String(this.resolveTemplateValue(agentSpec.prompt, prevOutput, stepOutputsById))
      const latestSession = input.sessionId ? this.core.store.getSession(input.sessionId) : session
      await this.evaluateStepGates(run, latestSession, 'spawn', { handle, role: agentSpec.role ?? handle }, stepIndex)

      const existingId = agentHandles.get(handle)
      const existingSess = existingId ? this.core.store.getSession(existingId) : null
      let targetSessionId: string
      let reusedSession = false

      if (existingSess && existingSess.runId === run.runId && existingSess.state !== 'stopped') {
        // A reused handle resumes a session the caller named, so it faces the same two checks as a steer.
        const caller = delegationActor(latestSession)
        const refusedDispatch = refuseDispatch(this.core.store, run.owner, caller, {
          action: `Workflow agent step '${handle}'`, target: existingSess,
        })
        if (refusedDispatch) {
          throw new HarnessPolicyError('privilege_escalation', 'I4', refusedDispatch.reason)
        }
        const refusedText = refuseTextDelivery(this.core.store, caller, existingSess)
        if (refusedText) {
          this.core.emitAndRecordEvent({
            runId: run.runId,
            sessionId: input.sessionId ?? null,
            kind: 'security.loophole2_blocked',
            taintTags: caller.taintTags,
            payload: { stepIndex, handle, targetSessionId: existingSess.sessionId, reason: refusedText.reason },
            nowMs: this.core.nowMs(),
          })
          throw new HarnessPolicyError('taint_violation', 'I3', refusedText.reason, 'L2')
        }
        targetSessionId = existingSess.sessionId
        reusedSession = true
        branchSessions?.add(targetSessionId)
        if (agentSpec.outputSchema) {
          configureSessionFinishContract(this.core, targetSessionId, {
            outputSchema: agentSpec.outputSchema,
            strict: agentSpec.strictOutputSchema !== false,
            resetSatisfied: true,
          })
        }
        await engine.resumeSession(targetSessionId, {
          prompt: resolvedPrompt,
          ...(agentSpec.systemPrompt ? { systemPrompt: agentSpec.systemPrompt } : {}),
          ...(agentSpec.maxTurns ? { maxTurns: agentSpec.maxTurns } : {}),
          ...(agentSpec.timeoutMs ? { timeoutMs: agentSpec.timeoutMs } : {}),
        })
      } else {
        const spawned = await engine.spawn({
          runId: run.runId,
          parentSessionId: input.sessionId ?? null,
          source,
          mode: 'single',
          role: agentSpec.role ?? handle,
          ...(agentSpec.agentSpecId ? { agentSpecId: agentSpec.agentSpecId } : {}),
          ...(agentSpec.runtimeId ? { runtimeId: agentSpec.runtimeId } : {}),
          ...(agentSpec.model ? { model: agentSpec.model } : {}),
          ...(agentSpec.workspaceMode ? { workspaceMode: agentSpec.workspaceMode } : {}),
          ...(agentSpec.sandboxTier ? { sandboxTier: agentSpec.sandboxTier } : {}),
          ...(agentSpec.readOnly !== undefined ? { readOnly: agentSpec.readOnly } : {}),
          ...(agentSpec.systemPrompt ? { systemPrompt: agentSpec.systemPrompt } : {}),
          prompt: resolvedPrompt,
          autoStart: true,
          postResultToBoard: true,
          ...(agentSpec.outputSchema ? { outputSchema: agentSpec.outputSchema, strictOutputSchema: agentSpec.strictOutputSchema } : {}),
          ...(agentSpec.maxTurns ? { maxTurns: agentSpec.maxTurns } : {}),
          ...(agentSpec.timeoutMs ? { timeoutMs: agentSpec.timeoutMs } : {}),
        })
        targetSessionId = spawned.sessions[0]!.sessionId
        agentHandles.set(handle, targetSessionId)
        branchSessions?.add(targetSessionId)
      }

      // Results and errors come back in this call, so nothing this step raises may steer the caller
      // until the whole workflow has returned.
      if (input.sessionId) {
        engine.holdSourceWakeups?.(targetSessionId)
        heldSteps.push(targetSessionId)
      }
      await this.waitForStep(engine, targetSessionId, agentSpec.timeoutMs ?? 30_000, input.signal)
      this.assertRequestAlive(input.signal)
      if (stepCtx.abortSignal?.aborted) {
        throw new Error('Workflow agent branch aborted due to sibling failure')
      }
      // Whatever this call says about the step from here on is the caller's answer about it.
      reportedSteps.add(targetSessionId)

      const afterSess = this.core.store.getSession(targetSessionId)
      if (afterSess?.state === 'running' || this.core.executions.has(targetSessionId)) {
        throw new Error(
          `Workflow agent '${handle}' (${targetSessionId}) did not finish within its time limit`,
        )
      }
      if (
        agentSpec.outputSchema &&
        agentSpec.strictOutputSchema !== false &&
        (isSessionBlockedByUnmetFinishContract(this.core, targetSessionId) || afterSess?.blockedReason === 'finish_contract_unmet')
      ) {
        throw new HarnessPolicyError(
          'invalid_state',
          'I7',
          `Workflow agent '${handle}' (${targetSessionId}) failed to satisfy finish(outputSchema) contract`,
        )
      }
      if (afterSess?.state === 'blocked') {
        throw new Error(
          `Workflow agent '${handle}' (${targetSessionId}) failed: ${afterSess.blockedReason ?? 'session_blocked'}`,
        )
      }

      // Still this tick, so no coalescing timer can deliver the wakeup between the wait and the collect.
      if (input.sessionId && afterSess) engine.collectInlineResult?.(input.sessionId, afterSess)

      // The step result is this session's own words, so the caller only gets them if it may read them.
      if (afterSess && !canReadSessionText(delegationActor(latestSession), afterSess)) {
        return {
          output: { withheld: WITHHELD_RESULT, sessionId: targetSessionId },
          sessionId: targetSessionId,
          reusedSession,
        }
      }
      const finishedOutput = getSessionFinishedOutput(this.core, targetSessionId)
      if (finishedOutput !== undefined) {
        return { output: finishedOutput, sessionId: targetSessionId, reusedSession }
      }
      const transcript = this.core.store.loadTranscript(targetSessionId)
      const latestAssistant = [...transcript].reverse().find(m => m.role === 'assistant')?.content
      const text = (typeof latestAssistant === 'string' && latestAssistant.trim()) || afterSess?.summary?.trim() || ''
      if (!text) {
        throw new Error(`Workflow agent '${handle}' (${targetSessionId}) returned no result`)
      }
      return { output: { text, sessionId: targetSessionId }, sessionId: targetSessionId, reusedSession }
    }

    try {
      let results: WorkflowStepOutcome[]
      if (input.mode === 'parallel') {
        const failFast = input.failFast !== false
        const abortController = new AbortController()
        const branchSessionsByIdx = new Map<number, Set<string>>()
        let firstFailureHandled = false

        const abortSiblings = async (failedIdx: number): Promise<void> => {
          if (firstFailureHandled) return
          firstFailureHandled = true
          abortController.abort()
          const siblingSessionIds = new Set<string>()
          for (const [bIdx, set] of branchSessionsByIdx.entries()) {
            if (bIdx === failedIdx) continue
            for (const sid of set) siblingSessionIds.add(sid)
          }
          if (siblingSessionIds.size > 0) {
            await Promise.allSettled(
              [...siblingSessionIds].map((sid) => {
                const s = this.core.store.getSession(sid)
                if (!s || s.state === 'stopped') return Promise.resolve()
                return engine.interruptSession(sid, 'workflow_parallel_fail_fast')
              }),
            )
            this.core.emitAndRecordEvent({
              runId: input.runId,
              sessionId: input.sessionId ?? null,
              kind: 'workflow.parallel_sibling_aborted',
              payload: { failedStepIndex: failedIdx, abortedSessionIds: [...siblingSessionIds] },
              nowMs: this.core.nowMs(),
            })
          }
        }

        const branchCtx: EngineToolInvocationContext = { ...ctx, abortSignal: abortController.signal }
        results = await Promise.all(
          input.steps.map(async (step, idx): Promise<WorkflowStepOutcome> => {
            const id = step.id ?? `step_${idx}`
            const branchSessions = new Set<string>()
            branchSessionsByIdx.set(idx, branchSessions)
            const label = step.agent ? `agent:${step.agent.handle.trim()}` : (step.tool ?? '').trim()
            try {
              if (step.agent) {
                const res = await executeAgentStep(step.agent, undefined, branchCtx, idx, branchSessions)
                stepOutputsById.set(id, res.output)
                return { id, tool: label, output: res.output, sessionId: res.sessionId, reusedSession: res.reusedSession }
              }
              const resolvedArgs = this.resolveTemplateValue(step.args ?? {}, undefined, stepOutputsById) as Record<string, unknown>
              const output = await executeToolStep(label, resolvedArgs, branchCtx, idx, branchSessions)
              stepOutputsById.set(id, output)
              return { id, tool: label, output }
            } catch (err) {
              if (failFast) {
                await abortSiblings(idx)
                throw err
              }
              return { id, tool: label, output: null, error: err instanceof Error ? err.message : String(err) }
            }
          }),
        )
      } else {
        results = []
        let prevOutput: unknown = undefined
        for (let idx = 0; idx < input.steps.length; idx++) {
          const step = input.steps[idx]!
          const id = step.id ?? `step_${idx}`
          if (step.agent) {
            const label = `agent:${step.agent.handle.trim()}`
            const res = await executeAgentStep(step.agent, prevOutput, ctx, idx)
            prevOutput = res.output
            stepOutputsById.set(id, res.output)
            results.push({ id, tool: label, output: res.output, sessionId: res.sessionId, reusedSession: res.reusedSession })
            continue
          }
          const toolName = (step.tool ?? '').trim()
          const engineTool = this.core.tools.get(toolName)
          const acceptsPrev = engineTool ? engineTool.acceptsPreviousResult !== false : true
          const stepCtx: EngineToolInvocationContext = {
            ...ctx,
            ...(prevOutput !== undefined ? { previousResult: prevOutput } : {}),
          }
          const resolvedArgs = this.resolveTemplateValue(step.args ?? {}, prevOutput, stepOutputsById) as Record<string, unknown>
          const args: Record<string, unknown> =
            acceptsPrev && prevOutput !== undefined && resolvedArgs.previousResult === undefined
              ? { ...resolvedArgs, previousResult: prevOutput }
              : resolvedArgs
          const output = await executeToolStep(toolName, args, stepCtx, idx)
          prevOutput = output
          stepOutputsById.set(id, output)
          results.push({ id, tool: toolName, output })
        }
      }

      const handlesOut = Object.fromEntries(agentHandles.entries())
      this.core.emitAndRecordEvent({
        runId: input.runId,
        sessionId: input.sessionId ?? null,
        kind: 'workflow.completed',
        payload: { mode: input.mode, stepCount: results.length, handles: Object.keys(handlesOut) },
        nowMs: this.core.nowMs(),
      })

      return {
        mode: input.mode,
        results,
        ...(agentHandles.size > 0 ? { handles: handlesOut } : {}),
      }
    } finally {
      // Nothing a step raised reached the caller by wakeup while the workflow ran. What this call
      // reported counts as delivered; the rest goes out once, now that the workflow is over.
      for (const sid of heldSteps.splice(0)) {
        engine.releaseSourceWakeups?.(sid, input.sessionId ?? null, reportedSteps.has(sid))
      }
    }
  }

  /**
   * Waits for one step. Its time limit measures the assistant's own work, so the clock stops while
   * the owner is being asked: an approval the owner grants lets the step carry on to the next one.
   */
  private async waitForStep(
    engine: HarnessEngineLike,
    sessionId: string,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const wait = (ms: number) => engine.waitForSessionIdle
      ? this.raceRequestAbort(engine.waitForSessionIdle(sessionId, ms), signal)
      : Promise.resolve()
    let budget = Math.max(0, timeoutMs)
    while (budget > 0) {
      const slice = Math.min(budget, 250)
      const started = this.core.nowMs()
      await wait(slice)
      if (signal?.aborted) return
      const session = this.core.store.getSession(sessionId)
      if (!session || (session.state !== 'running' && !this.core.executions.has(sessionId))) return
      const awaitingOwner = session.state === 'blocked' && session.blockedReason === 'policy_approval_required'
        && this.core.store.approvals.listPending({ sessionId }).length > 0
      if (!awaitingOwner) budget -= Math.max(1, this.core.nowMs() - started)
    }
  }

  /** Nobody is listening any more, so the workflow stops instead of running the rest of the steps. */
  private assertRequestAlive(signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
      throw new HarnessPolicyError('invalid_state', 'I7', 'Workflow stopped because the caller aborted the request')
    }
  }

  private async raceRequestAbort<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<void> {
    if (!signal) {
      await work
      return
    }
    await Promise.race([
      work,
      new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })),
    ])
  }

  private async evaluateStepGates(
    run: HarnessRun,
    session: HarnessSession | null,
    toolName: string,
    args: Record<string, unknown>,
    stepIndex: number,
  ): Promise<void> {
    if (this.core.policyGate) {
      const verdict = this.core.policyGate.evaluateToolCall({
        owner: run.owner,
        tool: toolName,
        args,
        cwd: session?.worktreePath ?? session?.cwd,
        scopeChain: [
          ...(session ? [`agent:${session.agentSpecId ?? session.role}`] : []),
          ...(run.originStream ? [`chat:${run.originStream}`] : []),
          'owner',
        ],
        taintTags: session?.taintTags ?? [],
      })
      if (verdict.decision !== 'always_allow') {
        this.core.emitAndRecordEvent({
          runId: run.runId,
          sessionId: session?.sessionId ?? null,
          kind: 'security.loophole4_blocked',
          taintTags: session?.taintTags ?? [],
          payload: { stepIndex, tool: toolName, decision: verdict.decision, reason: verdict.reason },
          nowMs: this.core.nowMs(),
        })
        throw new HarnessPolicyError(
          verdict.decision === 'deny' ? 'privilege_escalation' : 'write_gate_blocked',
          'I4',
          `Workflow tool '${toolName}' blocked by PolicyGate (${verdict.decision}): ${verdict.reason}`,
          'L4',
        )
      }
    }

    if (this.core.hookBus) {
      const hookRes = await this.core.hookBus.emitBeforeToolCall({
        toolName,
        args,
        owner: run.owner,
        sessionId: session?.sessionId,
        runId: run.runId,
      })
      if (hookRes.blocked) {
        throw new HarnessPolicyError(
          'privilege_escalation',
          'I4',
          hookRes.reason ?? `Workflow tool '${toolName}' blocked by HookBus`,
          'L4',
        )
      }
    }
  }

  private extractText(val: unknown): string {
    if (typeof val === 'string') return val
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const obj = val as Record<string, unknown>
      if (typeof obj.text === 'string') return obj.text
      if (typeof obj.body === 'string') return obj.body
      if (typeof obj.summary === 'string') return obj.summary
      if (typeof obj.result === 'string') return obj.result
    }
    return JSON.stringify(val ?? '')
  }

  private resolveTemplateValue(
    value: unknown,
    prevOutput: unknown,
    stepOutputsById: ReadonlyMap<string, unknown>,
  ): unknown {
    if (typeof value === 'string') {
      if (value === '$prev') return prevOutput
      if (value === '$prev.text') return this.extractText(prevOutput)
      if (value.startsWith('$prev.') && !value.includes(' ')) {
        const key = value.slice('$prev.'.length)
        if (prevOutput && typeof prevOutput === 'object' && !Array.isArray(prevOutput)) {
          return (prevOutput as Record<string, unknown>)[key]
        }
        return undefined
      }
      const exactStepMatch = /^\$steps\.([a-zA-Z0-9_-]+)(?:\.([a-zA-Z0-9_]+))?$/u.exec(value)
      if (exactStepMatch) {
        const stepVal = stepOutputsById.get(exactStepMatch[1]!)
        const field = exactStepMatch[2]
        if (!field) return stepVal
        if (field === 'text') return this.extractText(stepVal)
        if (stepVal && typeof stepVal === 'object' && !Array.isArray(stepVal)) {
          return (stepVal as Record<string, unknown>)[field]
        }
        return undefined
      }
      let out = value
      if (prevOutput !== undefined && out.includes('$prev.text')) {
        out = out.replace(/\$prev\.text/g, this.extractText(prevOutput))
      }
      if (stepOutputsById.size > 0 && out.includes('$steps.')) {
        out = out.replace(/\$steps\.([a-zA-Z0-9_-]+)(?:\.([a-zA-Z0-9_]+))?/gu, (_m, sid: string, field?: string) => {
          const stepVal = stepOutputsById.get(sid)
          if (!field || field === 'text') return this.extractText(stepVal)
          if (stepVal && typeof stepVal === 'object' && !Array.isArray(stepVal)) {
            const prop = (stepVal as Record<string, unknown>)[field]
            return typeof prop === 'string' ? prop : JSON.stringify(prop ?? '')
          }
          return ''
        })
      }
      return out
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.resolveTemplateValue(item, prevOutput, stepOutputsById))
    }
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = this.resolveTemplateValue(v, prevOutput, stepOutputsById)
      }
      return out
    }
    return value
  }
}
