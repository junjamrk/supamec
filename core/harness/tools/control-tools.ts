import type { z } from 'zod'
import { defineAgentToolSchema } from '../agent-spec.ts'
import { HarnessPolicyError } from '../types.ts'
import { type HarnessFacade } from '../facade.ts'
import { createLcmTools, lcmDescribeSchema, lcmExpandSchema, lcmGrepSchema } from '../lcm.ts'
import { delegationActor, sessionReplyView } from '../delegation-guard.ts'
import { isSensitivityPermitted, sensitivityFromTaintTags, type HarnessSession } from '../schema.ts'
import {
  handoffToAgentSchema,
  harnessControlSchema,
  interruptSchema,
  killSchema,
  runWorkflowSchema,
  spawnSchema,
  steerSchema,
  switchModelSchema,
} from './schemas.ts'
import {
  assertControlAuthorization,
  enforceSteerTaintPolicy,
  requireBoundSessionId,
  type HarnessTool,
  type HarnessToolContext,
} from './types.ts'

/** Every session record a control tool hands back goes through the shared read check. */
async function replyView<T extends HarnessSession | readonly HarnessSession[]>(
  engine: HarnessFacade,
  ctx: HarnessToolContext,
  work: T | Promise<T>,
): Promise<T> {
  const value = await work
  const caller = delegationActor(ctx.sessionId ? engine.store.getSession(ctx.sessionId) : null)
  const view = Array.isArray(value)
    ? (value as readonly HarnessSession[]).map(s => sessionReplyView(caller, s))
    : sessionReplyView(caller, value as HarnessSession)
  return view as T
}

export function createControlAndLifecycleTools(engine: HarnessFacade): HarnessTool[] {
  const defineAgent: HarnessTool<z.infer<typeof defineAgentToolSchema>> = {
    name: 'define_agent',
    description: 'Register or update a reusable SuperAgentSpec/AgentSpec definition.',
    inputSchema: defineAgentToolSchema,
    readOnly: false,
    execute(input, ctx) {
      const payload = {
        ...input,
        runId: ctx.runId,
        sessionId: ctx.sessionId,
        owner: ctx.owner,
      }
      return engine.defineAgent(payload, 'required')
    },
  }

  const spawnTool: HarnessTool<z.infer<typeof spawnSchema>> = {
    name: 'spawn',
    description: 'Spawn child or peer agent sessions (single, n replicas, tasks shards, or fork) in inherit/worktree/remote workspace.',
    inputSchema: spawnSchema,
    readOnly: false,
    execute(input, ctx) {
      const isAgent = ctx.isAgentTurn === true
      return engine.spawn({
        runId: ctx.runId,
        parentSessionId: isAgent
          ? (ctx.sessionId ?? null)
          : (input.parentSessionId !== undefined ? input.parentSessionId : (ctx.sessionId ?? null)),
        source: isAgent ? 'agent' : (input.source ?? ctx.source ?? 'agent'),
        mode: input.mode,
        count: input.count,
        tasks: input.tasks,
        agentSpecId: input.agentSpecId ?? input.specId,
        kind: input.kind,
        runtimeId: input.runtimeId,
        model: input.model,
        providerCeiling: isAgent ? undefined : input.providerCeiling,
        role: input.role,
        workspaceMode: input.workspaceMode,
        cwd: input.cwd,
        sandboxTier: input.sandboxTier,
        ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
        ...(input.toolsDeny !== undefined ? { toolsDeny: input.toolsDeny } : {}),
        nativeSessionId: input.nativeSessionId,
        forkUpToSeq: input.forkUpToSeq,
        taintTags: input.taintTags,
        maxSensitivity: input.maxSensitivity,
        autonomy: input.autonomy,
        budgetTokens: input.budgetTokens,
        summary: input.summary,
        prompt: input.prompt,
        systemPrompt: input.systemPrompt,
        autoStart: input.autoStart,
        maxTurns: input.maxTurns,
        postResultToBoard: input.postResultToBoard,
        requestId: input.requestId,
        skipCanaryProbe: isAgent ? false : input.skipCanaryProbe,
      })
    },
  }

  const steerTool: HarnessTool<z.infer<typeof steerSchema>> = {
    name: 'steer',
    description: 'Inject a steering instruction into a running or waiting session.',
    inputSchema: steerSchema,
    readOnly: false,
    execute(input, ctx) {
      const { target, caller } = assertControlAuthorization(engine, ctx, input.sessionId, 'steer')
      if (input.action !== 'interrupt') {
        enforceSteerTaintPolicy(engine, caller, target)
      }
      return replyView(engine, ctx, engine.steerSession(input.sessionId, input.message, input.action))
    },
  }

  const interruptTool: HarnessTool<z.infer<typeof interruptSchema>> = {
    name: 'interrupt',
    description: 'Interrupt an active session and transition it to waiting.',
    inputSchema: interruptSchema,
    readOnly: false,
    execute(input, ctx) {
      assertControlAuthorization(engine, ctx, input.sessionId, 'interrupt')
      return replyView(engine, ctx, engine.interruptSession(input.sessionId, input.reason))
    },
  }

  const switchModelTool: HarnessTool<z.infer<typeof switchModelSchema>> = {
    name: 'switch_model',
    description: 'Hot-switch a session model after checking session taint against target provider sensitivity ceiling.',
    inputSchema: switchModelSchema,
    readOnly: false,
    execute(input, ctx) {
      const isAgent = ctx.isAgentTurn === true
      const sessionId = isAgent
        ? requireBoundSessionId(ctx, 'switch_model')
        : (input.sessionId ?? ctx.sessionId)
      if (!sessionId) {
        throw new Error('switch_model requires sessionId or active ctx.sessionId')
      }
      return replyView(engine, ctx, engine.switchModel({
        sessionId,
        targetModel: input.targetModel,
        targetProviderCeiling: isAgent ? undefined : input.targetProviderCeiling,
      }))
    },
  }

  const killTool: HarnessTool<z.infer<typeof killSchema>> = {
    name: 'kill',
    description: 'Terminate a session (and optionally its child subtree) cleanly.',
    inputSchema: killSchema,
    readOnly: false,
    execute(input, ctx) {
      assertControlAuthorization(engine, ctx, input.sessionId, 'kill')
      return replyView(engine, ctx, engine.killSession(input.sessionId, {
        reason: input.reason,
        cascadeChildren: input.cascadeChildren,
      }))
    },
  }

  const runWorkflowTool: HarnessTool<z.infer<typeof runWorkflowSchema>> = {
    name: 'run_workflow',
    description: 'Run a code-orchestrated parallel (with fail-fast sibling abort) or pipeline workflow over registered tools and stateful reusable agent handles (with finish outputSchema).',
    inputSchema: runWorkflowSchema,
    readOnly: false,
    execute(input, ctx) {
      const isAgentTurn = ctx.isAgentTurn === true || ctx.source !== 'owner_ui'
      return engine.runWorkflow({
        runId: ctx.runId,
        sessionId: ctx.sessionId,
        source: ctx.isAgentTurn === true ? 'agent' : (ctx.source ?? 'agent'),
        isAgentTurn,
        mode: input.mode,
        ...(input.failFast !== undefined ? { failFast: input.failFast } : {}),
        ...(input.handles ? { handles: input.handles } : {}),
        steps: input.steps,
      })
    },
  }

  const handoffToAgentTool: HarnessTool<z.infer<typeof handoffToAgentSchema>> = {
    name: 'handoff_to_agent',
    description: 'Hand off work to another agent via 5-tier addressing (sessionId, specId, spec name, role, or @coordinator) with hop limits, loop detection, taint propagation, and idempotent deliveryKey.',
    inputSchema: handoffToAgentSchema,
    readOnly: false,
    execute(input, ctx) {
      const fromSessionId = ctx.isAgentTurn === true
        ? requireBoundSessionId(ctx, 'handoff_to_agent')
        : (input.fromSessionId ?? ctx.sessionId)
      if (!fromSessionId) {
        throw new Error('handoff_to_agent requires fromSessionId or active ctx.sessionId')
      }
      return engine.handoffToAgent({
        runId: ctx.runId,
        fromSessionId,
        target: input.target,
        reason: input.reason,
        payload: input.payload,
        crossAvatar: input.crossAvatar,
        deliveryKey: input.deliveryKey,
        autoStart: input.autoStart,
      })
    },
  }

  const harnessControlTool: HarnessTool<z.infer<typeof harnessControlSchema>> = {
    name: 'harness_control',
    description: 'Unified session/run control tool supporting list_runs, steer, interrupt, switch_model, stop_run, resume, and kill.',
    inputSchema: harnessControlSchema,
    readOnly: false,
    async execute(input, ctx) {
      if (input.action === 'list_runs') {
        const caller = delegationActor(ctx.sessionId ? engine.store.getSession(ctx.sessionId) : null)
        const runs = engine.store.listRuns({ owner: ctx.owner, limit: 20 })
        return {
          ok: true,
          runs: runs.map((r) => ({
            runId: r.runId,
            title: r.title,
            state: r.state,
            outboxFrozen: r.outboxFrozen,
            sessions: engine.store.listSessions({ runId: r.runId }).map(s => sessionReplyView(caller, s)),
          })),
        }
      }
      if (input.action === 'stop_run') {
        if (ctx.isAgentTurn === true) {
          throw new HarnessPolicyError('privilege_escalation', 'I4', 'Agent turns cannot call stop_run directly')
        }
        const runId = input.runId ?? ctx.runId
        const stopped = await engine.stopRun(runId, input.reason ?? input.message ?? 'Stopped via harness_control')
        return { ok: true, run: stopped.run, stoppedSessions: stopped.stoppedSessions }
      }
      const targetSessionId = input.sessionId ?? ctx.sessionId
      if (!targetSessionId) {
        throw new Error(`harness_control '${input.action}' requires sessionId`)
      }
      if (input.action === 'steer') {
        if (!input.message) throw new Error('harness_control steer requires message')
        const { target, caller } = assertControlAuthorization(engine, ctx, targetSessionId, 'steer')
        enforceSteerTaintPolicy(engine, caller, target)
        const session = await replyView(engine, ctx, engine.steerSession(targetSessionId, input.message, 'steer'))
        return { ok: true, session }
      }
      if (input.action === 'interrupt') {
        assertControlAuthorization(engine, ctx, targetSessionId, 'interrupt')
        const session = await replyView(engine, ctx, engine.interruptSession(targetSessionId, input.reason ?? input.message ?? 'Interrupted'))
        return { ok: true, session }
      }
      if (input.action === 'resume') {
        const { target, caller } = assertControlAuthorization(engine, ctx, targetSessionId, 'resume')
        const resumePrompt = input.prompt ?? input.message
        if (
          resumePrompt
          || (caller && !isSensitivityPermitted(sensitivityFromTaintTags(caller.taintTags, caller.maxSensitivity), target.providerCeiling))
        ) {
          enforceSteerTaintPolicy(engine, caller, target)
        }
        const session = await replyView(engine, ctx, engine.resumeSession(targetSessionId, {
          ...(resumePrompt ? { prompt: resumePrompt } : {}),
        }))
        return { ok: true, session }
      }
      if (input.action === 'kill') {
        assertControlAuthorization(engine, ctx, targetSessionId, 'kill')
        const stopped = await replyView(engine, ctx, engine.killSession(targetSessionId, {
          reason: input.reason ?? input.message,
          cascadeChildren: input.cascadeChildren,
        }))
        return { ok: true, stoppedSessions: stopped }
      }
      if (!input.targetModel) throw new Error('harness_control switch_model requires targetModel')
      assertControlAuthorization(engine, ctx, targetSessionId, 'switch_model')
      const session = await replyView(engine, ctx, engine.switchModel({
        sessionId: targetSessionId,
        targetModel: input.targetModel,
      }))
      return { ok: true, session }
    },
  }

  const lcmToolsRaw = createLcmTools(engine.store)
  const lcmGrepTool: HarnessTool<z.infer<typeof lcmGrepSchema>> = {
    name: 'lcm_grep',
    description: lcmToolsRaw[0]!.description,
    inputSchema: lcmGrepSchema,
    readOnly: true,
    replay: 'safe',
    execute(input, ctx) {
      return lcmToolsRaw[0]!.execute(input as Record<string, unknown>, ctx.sessionId)
    },
  }
  const lcmDescribeTool: HarnessTool<z.infer<typeof lcmDescribeSchema>> = {
    name: 'lcm_describe',
    description: lcmToolsRaw[1]!.description,
    inputSchema: lcmDescribeSchema,
    readOnly: true,
    replay: 'safe',
    execute(input, ctx) {
      return lcmToolsRaw[1]!.execute(input as Record<string, unknown>, ctx.sessionId)
    },
  }
  const lcmExpandTool: HarnessTool<z.infer<typeof lcmExpandSchema>> = {
    name: 'lcm_expand',
    description: lcmToolsRaw[2]!.description,
    inputSchema: lcmExpandSchema,
    readOnly: true,
    replay: 'safe',
    execute(input, ctx) {
      return lcmToolsRaw[2]!.execute(input as Record<string, unknown>, ctx.sessionId)
    },
  }

  return [
    defineAgent as HarnessTool,
    spawnTool as HarnessTool,
    steerTool as HarnessTool,
    interruptTool as HarnessTool,
    switchModelTool as HarnessTool,
    killTool as HarnessTool,
    runWorkflowTool as HarnessTool,
    handoffToAgentTool as HarnessTool,
    harnessControlTool as HarnessTool,
    lcmGrepTool as HarnessTool,
    lcmDescribeTool as HarnessTool,
    lcmExpandTool as HarnessTool,
  ]
}
