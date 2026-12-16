import type { HarnessRun, HarnessSession, SpawnSource, WorkflowMode } from './schema.ts'
import {
  FORBIDDEN_SHELL_TOOLS,
  HarnessPolicyError,
  type EngineToolInvocationContext,
  type HarnessCoreState,
  type HarnessEngineLike,
  type RegisteredEngineTool,
  type RunWorkflowInput,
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

  async runWorkflow(input: RunWorkflowInput): Promise<{ mode: WorkflowMode; results: WorkflowStepOutcome[] }> {
    const now = this.core.nowMs()
    const run = this.core.store.getRun(input.runId)
    if (!run) {
      throw new HarnessPolicyError('not_found', 'I7', `Run not found: ${input.runId}`)
    }
    if (run.state === 'stopped') {
      throw new HarnessPolicyError('invalid_state', 'I5', `Cannot run workflow in stopped run: ${run.runId}`)
    }
    if (!this.engine) {
      throw new HarnessPolicyError('invalid_state', 'I7', 'WorkflowExecutor not bound to HarnessEngine')
    }

    const session = input.sessionId ? this.core.store.getSession(input.sessionId) : null
    const allToolNames = new Set<string>([
      ...this.core.tools.keys(),
      ...(this.core.toolRegistry ? this.core.toolRegistry.list().map((t) => t.name) : []),
    ])
    const allowedSet = this.core.resolveSessionAllowedTools(session, [...allToolNames])

    // Loophole 4 + P0-7: validate every step strictly resolves to a registered allowed tool (never bare shell)
    for (let i = 0; i < input.steps.length; i++) {
      const step = input.steps[i]!
      const toolName = step.tool.trim()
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
          payload: { stepIndex: i, tool: step.tool, reason: 'bare_shell_forbidden' },
          nowMs: now,
        })
        throw new HarnessPolicyError(
          'workflow_shell_forbidden',
          'I7',
          `Loophole 4 blocked: workflow step '${step.tool}' cannot spawn bare shells or arbitrary commands`,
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
          payload: { stepIndex: i, tool: step.tool, reason: 'unregistered_tool' },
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
    const ctx: EngineToolInvocationContext = {
      engine: this.engine,
      runId: input.runId,
      sessionId: input.sessionId,
      source,
      isAgentTurn,
    }

    const executeStep = async (
      toolName: string,
      args: Record<string, unknown>,
      stepCtx: EngineToolInvocationContext,
      stepIndex: number,
    ): Promise<unknown> => {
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

    let results: WorkflowStepOutcome[]
    if (input.mode === 'parallel') {
      results = await Promise.all(
        input.steps.map(async (step, idx) => {
          const id = step.id ?? `step_${idx}`
          const toolName = step.tool.trim()
          const output = await executeStep(toolName, step.args ?? {}, ctx, idx)
          return { id, tool: toolName, output }
        }),
      )
    } else {
      results = []
      let prevOutput: unknown = undefined
      for (let idx = 0; idx < input.steps.length; idx++) {
        const step = input.steps[idx]!
        const id = step.id ?? `step_${idx}`
        const toolName = step.tool.trim()
        const engineTool = this.core.tools.get(toolName)
        const acceptsPrev = engineTool ? engineTool.acceptsPreviousResult !== false : true
        const stepCtx: EngineToolInvocationContext = {
          ...ctx,
          ...(prevOutput !== undefined ? { previousResult: prevOutput } : {}),
        }
        const resolvedArgs = prevOutput !== undefined
          ? (this.resolvePipelineArgs(step.args ?? {}, prevOutput) as Record<string, unknown>)
          : { ...(step.args ?? {}) }
        const args: Record<string, unknown> =
          acceptsPrev && prevOutput !== undefined && resolvedArgs.previousResult === undefined
            ? { ...resolvedArgs, previousResult: prevOutput }
            : resolvedArgs
        const output = await executeStep(toolName, args, stepCtx, idx)
        prevOutput = output
        results.push({ id, tool: toolName, output })
      }
    }

    this.core.emitAndRecordEvent({
      runId: input.runId,
      sessionId: input.sessionId ?? null,
      kind: 'workflow.completed',
      payload: { mode: input.mode, stepCount: results.length },
      nowMs: this.core.nowMs(),
    })

    return { mode: input.mode, results }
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
          payload: {
            stepIndex,
            tool: toolName,
            decision: verdict.decision,
            reason: verdict.reason,
          },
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
    } else if (this.core.pluginRegistry) {
      const hookRes = await this.core.pluginRegistry.runBeforeToolCall({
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
          hookRes.reason ?? `Workflow tool '${toolName}' blocked by plugin hook`,
          'L4',
        )
      }
    }
  }

  private extractPrevText(prevOutput: unknown): string {
    if (typeof prevOutput === 'string') return prevOutput
    if (prevOutput && typeof prevOutput === 'object' && !Array.isArray(prevOutput)) {
      const obj = prevOutput as Record<string, unknown>
      if (typeof obj.text === 'string') return obj.text
      if (typeof obj.body === 'string') return obj.body
      if (typeof obj.summary === 'string') return obj.summary
      if (typeof obj.result === 'string') return obj.result
    }
    return JSON.stringify(prevOutput ?? '')
  }

  private resolvePipelineArgs(value: unknown, prevOutput: unknown): unknown {
    if (typeof value === 'string') {
      if (value === '$prev') return prevOutput
      if (value === '$prev.text') return this.extractPrevText(prevOutput)
      if (value.startsWith('$prev.')) {
        const key = value.slice('$prev.'.length)
        if (prevOutput && typeof prevOutput === 'object' && !Array.isArray(prevOutput)) {
          return (prevOutput as Record<string, unknown>)[key]
        }
        return undefined
      }
      if (value.includes('$prev.text')) {
        return value.replace(/\$prev\.text/g, this.extractPrevText(prevOutput))
      }
      return value
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.resolvePipelineArgs(item, prevOutput))
    }
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = this.resolvePipelineArgs(v, prevOutput)
      }
      return out
    }
    return value
  }
}
