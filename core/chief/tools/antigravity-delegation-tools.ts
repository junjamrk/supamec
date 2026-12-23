import { z } from 'zod'
import type { HarnessFacade } from '../../harness/facade.ts'
import {
  type HarnessSession,
  isExternalCliRuntime,
  isSensitivityPermitted,
  maxSensitivityLevel,
  sensitivityFromTaintTags,
} from '../../harness/schema.ts'
import { workflowAgentStepSchema } from '../../harness/tools/schemas.ts'
import type { ChiefToolContext, McpShapeTool, SensitivityLevel } from '../tools.ts'
import { READONLY_WORKER_TOOLS_DENY } from './harness-tools.ts'

/** Stops waiting as soon as the caller stops listening, so an abandoned result stays undelivered. */
async function waitInline(ctx: ChiefToolContext, harness: HarnessFacade, sessionId: string, waitMs: number) {
  if (waitMs <= 0 || ctx.signal?.aborted) return
  const settled = harness.mailbox.waitForInlineResult(sessionId, waitMs)
  if (!ctx.signal) return settled
  const signal = ctx.signal
  await Promise.race([settled, new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))])
}

function collectInline(ctx: ChiefToolContext, child: HarnessSession, waitMs: number) {
  if (!waitMs || ctx.signal?.aborted || !ctx.sessionId || child.parentSessionId !== ctx.sessionId || child.state !== 'waiting' || !child.summary) return
  const completed = ctx.harness?.listPendingWakeups(ctx.sessionId).findLast(item =>
    item.kind === 'child_completed' && item.sourceSessionId === child.sessionId && item.payload.summary === child.summary?.slice(0, 300))
  if (completed) ctx.harness?.store.markWakeupsDelivered([completed.id], ctx.clock.now().getTime())
}

function resolveOrStartChiefRun(
  ctx: ChiefToolContext,
  harness: HarnessFacade,
  opts: {
    requestedRunId?: string
    titleFallback: string
    goalFallback: string
  },
): { ok: true; runId: string; parentSessionId: string | null } | { ok: false; error: string } {
  const turnTaint = ctx.getTurnTaint?.() ?? { maxSensitivity: 'normal' as SensitivityLevel, taintTags: [] }
  const targetRunId =
    opts.requestedRunId ??
    ctx.runId ??
    (ctx.sessionId ? harness.store.getSession(ctx.sessionId)?.runId : undefined)
  const existingRun = targetRunId ? harness.store.getRun(targetRunId) : null

  if (existingRun) {
    if (existingRun.owner !== ctx.owner) {
      return { ok: false, error: 'Run owner mismatch' }
    }
    const sessions = harness.store.listSessions({ runId: existingRun.runId })
    const parentSessionId =
      (ctx.sessionId && sessions.some((s) => s.sessionId === ctx.sessionId) ? ctx.sessionId : null) ??
      sessions.find((s) => s.depth === 0 && s.state !== 'stopped')?.sessionId ??
      null
    if (parentSessionId && (turnTaint.taintTags.length > 0 || turnTaint.maxSensitivity !== 'normal')) {
      harness.store.addSessionTaint(
        parentSessionId,
        [
          ...turnTaint.taintTags,
          ...(turnTaint.maxSensitivity === 'l4'
            ? ['l4']
            : turnTaint.maxSensitivity === 'unknown'
              ? ['unknown']
              : []),
        ],
        ctx.clock.now().getTime(),
      )
    }
    return { ok: true, runId: existingRun.runId, parentSessionId }
  }

  const started = harness.startRun({
    owner: ctx.owner,
    title: opts.titleFallback,
    goal: opts.goalFallback.slice(0, 400),
    rootSession: {
      runtimeId: 'internal',
      role: 'chief_coordinator',
      maxSensitivity: turnTaint.maxSensitivity,
      taintTags: [...turnTaint.taintTags],
      autonomy: 'ask',
    },
  })
  return {
    ok: true,
    runId: started.run.runId,
    parentSessionId: started.rootSession?.sessionId ?? null,
  }
}

const invokeSubagentInputSchema = z
  .object({
    runId: z.string().trim().min(1).optional(),
    role: z.string().trim().min(1).max(120).optional(),
    specId: z.string().trim().min(1).max(160).optional(),
    prompt: z.string().trim().min(1).max(8_000),
    workspace: z.enum(['inherit', 'worktree']).default('inherit'),
    cwd: z.string().trim().min(1).optional(),
    model: z.string().trim().max(160).optional(),
    readOnly: z.boolean().optional(),
    toolsDeny: z.array(z.string().trim().min(1)).optional(),
    outputSchema: z.record(z.unknown()).optional(),
    waitForResultMs: z.number().int().min(0).max(60_000).default(0),
    requestId: z.string().trim().min(1).max(160).optional(),
  })
  .strict()

const sendMessageInputSchema = z
  .object({
    recipient: z.string().trim().min(1).optional(),
    sessionId: z.string().trim().min(1).optional(),
    message: z.string().trim().min(1).max(8_000),
    waitForResultMs: z.number().int().min(0).max(60_000).default(0),
    resetFinishContract: z.boolean().default(true),
    outputSchema: z.record(z.unknown()).optional(),
  })
  .strict()

const chiefWorkflowStepSchema = z
  .object({
    id: z.string().trim().min(1).optional(),
    tool: z.string().trim().min(1).optional(),
    args: z.record(z.unknown()).optional(),
    agent: workflowAgentStepSchema.optional(),
  })
  .strict()
  .refine((s) => Boolean(s.tool) !== Boolean(s.agent), {
    message: 'Each workflow step must specify either tool or agent (exclusively)',
  })

const chiefRunWorkflowInputSchema = z
  .object({
    runId: z.string().trim().min(1).optional(),
    mode: z.enum(['parallel', 'pipeline']),
    failFast: z.boolean().optional(),
    handles: z.record(z.string().trim().min(1)).optional(),
    steps: z.array(chiefWorkflowStepSchema).min(1).max(16),
  })
  .strict()

export function createAntigravityDelegationTools(): readonly McpShapeTool[] {
  const invokeSubagent: McpShapeTool<z.infer<typeof invokeSubagentInputSchema>> = {
    name: 'invoke_subagent',
    description:
      'Launch an isolated subagent in the background (Reactive Wakeup on completion) or wait inline when waitForResultMs > 0. Reuse its returned sessionId via send_message for follow-up turns instead of re-spawning.',
    readOnly: false,
    inputSchema: invokeSubagentInputSchema,
    async execute(input, ctx) {
      if (!ctx.harness) return { ok: false, error: 'HarnessEngine is not configured on this host' }
      const harness = ctx.harness as unknown as HarnessFacade
      const spec = input.specId ? harness.store.getAgentSpec(input.specId) : null
      if (input.specId && (!spec || spec.owner !== ctx.owner)) {
        return { ok: false, error: `AgentSpec not found: ${input.specId}` }
      }
      const effectiveRole = input.role ?? spec?.role
      if (!effectiveRole) {
        return { ok: false, error: 'Either role or specId is required for invoke_subagent' }
      }

      const resolved = resolveOrStartChiefRun(ctx, harness, {
        requestedRunId: input.runId,
        titleFallback: `Chief Subagent: ${effectiveRole}`,
        goalFallback: input.prompt,
      })
      if (!resolved.ok) return resolved

      const turnTaint = ctx.getTurnTaint?.() ?? { maxSensitivity: 'normal' as SensitivityLevel, taintTags: [] }
      const enforceReadOnly = input.readOnly === true || spec?.sandboxTier === 'seatbelt_ro'
      const effectiveToolsDeny = enforceReadOnly
        ? [...new Set([...(input.toolsDeny ?? []), ...READONLY_WORKER_TOOLS_DENY])]
        : input.toolsDeny

      const hasOutputSchema = Boolean(input.outputSchema && Object.keys(input.outputSchema).length > 0)
      const spawned = await harness.spawn({
        runId: resolved.runId,
        parentSessionId: resolved.parentSessionId,
        source: 'agent',
        mode: 'single',
        ...(input.specId ? { agentSpecId: input.specId } : {}),
        ...(spec?.runtimeId ? { runtimeId: spec.runtimeId } : {}),
        model: input.model,
        role: effectiveRole,
        workspaceMode: input.workspace,
        cwd: input.cwd,
        ...(enforceReadOnly ? { sandboxTier: 'seatbelt_ro' as const, readOnly: true } : {}),
        ...(effectiveToolsDeny && effectiveToolsDeny.length > 0 ? { toolsDeny: effectiveToolsDeny } : {}),
        ...(turnTaint.taintTags.length > 0 ? { taintTags: [...turnTaint.taintTags] } : {}),
        ...(turnTaint.maxSensitivity !== 'normal' ? { maxSensitivity: turnTaint.maxSensitivity } : {}),
        prompt: input.prompt,
        autoStart: !hasOutputSchema,
        postResultToBoard: true,
        requestId: input.requestId,
      })

      const child = spawned.sessions[0]
      if (!child) return { ok: false, error: 'Failed to create subagent session' }

      if (hasOutputSchema && input.outputSchema) {
        harness.bindFinishContract(child.sessionId, {
          outputSchema: input.outputSchema,
          strict: true,
        })
        await harness.launchSession(child.sessionId, {
          prompt: input.prompt,
          postResultToBoard: true,
        })
      }
      await waitInline(ctx, harness, child.sessionId, input.waitForResultMs)

      const latest = harness.store.getSession(child.sessionId) ?? child
      if (!spawned.deduplicated) collectInline(ctx, latest, input.waitForResultMs)
      const finishedOutput = harness.getFinishedOutput(child.sessionId)
      return {
        ok: true,
        runId: resolved.runId,
        sessionId: latest.sessionId,
        role: latest.role,
        state: latest.state,
        worktreePath: latest.worktreePath,
        asyncBackground: latest.state === 'running',
        summary: latest.summary,
        ...(finishedOutput !== undefined ? { finishedOutput } : {}),
      }
    },
  }

  const sendMessage: McpShapeTool<z.infer<typeof sendMessageInputSchema>> = {
    name: 'send_message',
    description:
      'Send a follow-up instruction or review feedback to an existing subagent session by sessionId (recipient), preserving its multi-turn transcript and workspace context instead of cold-spawning.',
    readOnly: false,
    inputSchema: sendMessageInputSchema,
    async execute(input, ctx) {
      if (!ctx.harness) return { ok: false, error: 'HarnessEngine is not configured on this host' }
      const harness = ctx.harness as unknown as HarnessFacade
      const targetSessionId = (input.recipient ?? input.sessionId ?? '').trim()
      if (!targetSessionId) {
        return { ok: false, error: 'recipient (or sessionId) is required for send_message' }
      }
      const targetSession = harness.store.getSession(targetSessionId)
      if (!targetSession) {
        return { ok: false, error: `Subagent session not found: ${targetSessionId}` }
      }
      const run = harness.store.getRun(targetSession.runId)
      if (!run || run.owner !== ctx.owner) {
        return { ok: false, error: 'Target subagent session belongs to another owner or missing run' }
      }
      if (targetSession.state === 'stopped') {
        return { ok: false, error: `Subagent session '${targetSessionId}' is permanently stopped; invoke a new subagent instead` }
      }

      const turnTaint = ctx.getTurnTaint?.() ?? { maxSensitivity: 'normal' as SensitivityLevel, taintTags: [] }
      const mergedTags = [
        ...targetSession.taintTags,
        ...turnTaint.taintTags,
        ...(turnTaint.maxSensitivity === 'l4'
          ? ['l4']
          : turnTaint.maxSensitivity === 'unknown'
            ? ['unknown']
            : []),
      ]
      const targetSens: SensitivityLevel =
        targetSession.maxSensitivity === 'l4'
          ? 'l4'
          : targetSession.maxSensitivity === 'unknown'
            ? 'unknown'
            : 'normal'
      const effectiveSens = maxSensitivityLevel(
        turnTaint.maxSensitivity,
        maxSensitivityLevel(targetSens, sensitivityFromTaintTags(mergedTags, 'normal')),
      )
      if (
        (effectiveSens === 'l4' && isExternalCliRuntime(targetSession.runtimeId)) ||
        !isSensitivityPermitted(effectiveSens, targetSession.providerCeiling)
      ) {
        return {
          ok: false,
          blocked: true,
          invariant: 'I3',
          loophole: 'L2',
          reason: `Taint ceiling violation: cannot deliver '${effectiveSens}' message to subagent '${targetSessionId}' (runtime '${targetSession.runtimeId}', ceiling '${targetSession.providerCeiling}')`,
        }
      }

      const nowMs = ctx.clock.now().getTime()
      if (mergedTags.length > targetSession.taintTags.length) {
        harness.store.addSessionTaint(targetSessionId, mergedTags, nowMs)
      }

      const sessions = harness.store.listSessions({ runId: run.runId })
      const senderId =
        (ctx.sessionId && sessions.some((s) => s.sessionId === ctx.sessionId) ? ctx.sessionId : null) ??
        sessions.find((s) => s.depth === 0)?.sessionId ??
        targetSession.parentSessionId
      if (senderId) {
        harness.postBoard({
          runId: run.runId,
          fromSessionId: senderId,
          toSessionId: targetSessionId,
          topic: 'send_message',
          wakeRecipient: false, // The steer or resume below delivers this message.
          body: input.message,
          ...(mergedTags.length > 0 ? { taintTags: mergedTags } : {}),
        })
      }

      if (input.outputSchema && Object.keys(input.outputSchema).length > 0) {
        harness.bindFinishContract(targetSessionId, {
          outputSchema: input.outputSchema,
          strict: true,
          resetSatisfied: input.resetFinishContract !== false,
        })
      }

      let deliveryMode: 'steered' | 'resumed'
      if (targetSession.state === 'running' && targetSession.hasLiveExec) {
        deliveryMode = 'steered'
        await harness.steerSession(targetSessionId, input.message, 'steer')
      } else {
        deliveryMode = 'resumed'
        await harness.resumeSession(targetSessionId, {
          prompt: input.message,
          postResultToBoard: true,
        })
      }

      await waitInline(ctx, harness, targetSessionId, input.waitForResultMs)

      const latest = harness.store.getSession(targetSessionId) ?? targetSession
      collectInline(ctx, latest, input.waitForResultMs)
      const asyncBackground = input.waitForResultMs === 0 || latest.state === 'running'
      const finishedOutput = asyncBackground ? undefined : harness.getFinishedOutput(targetSessionId)
      return {
        ok: true,
        runId: run.runId,
        sessionId: latest.sessionId,
        reusedSession: true,
        deliveryMode,
        state: latest.state,
        asyncBackground,
        summary: asyncBackground ? null : latest.summary,
        ...(finishedOutput !== undefined ? { finishedOutput } : {}),
      }
    },
  }

  const runWorkflowTool: McpShapeTool<z.infer<typeof chiefRunWorkflowInputSchema>> = {
    name: 'run_workflow',
    description:
      'Execute a structured parallel fan-out (with fail-fast sibling abort) or staged pipeline (supporting stateful reusable agent handles like coder -> verifier -> coder -> verifier with finish(outputSchema) contracts).',
    readOnly: false,
    inputSchema: chiefRunWorkflowInputSchema,
    async execute(input, ctx) {
      if (!ctx.harness) return { ok: false, error: 'HarnessEngine is not configured on this host' }
      const harness = ctx.harness as unknown as HarnessFacade
      const resolved = resolveOrStartChiefRun(ctx, harness, {
        requestedRunId: input.runId,
        titleFallback: `Chief Workflow (${input.mode})`,
        goalFallback: `Workflow ${input.mode}: ${input.steps.map((s) => s.id).join(' -> ')}`,
      })
      if (!resolved.ok) return resolved

      const wfRes = await harness.runWorkflow({
        runId: resolved.runId,
        mode: input.mode,
        failFast: input.failFast,
        handles: input.handles,
        steps: input.steps,
      })
      return {
        ok: true,
        runId: resolved.runId,
        ...wfRes,
      }
    },
  }

  return [invokeSubagent, sendMessage, runWorkflowTool]
}
