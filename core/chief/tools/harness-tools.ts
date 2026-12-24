import { z } from 'zod'
import type { HarnessFacade } from '../../harness/facade.ts'
import { defineAgentToolSchema, type DefineAgentToolInput } from '../../harness/agent-spec.ts'
import { defaultAssistantDescription, hasHelperBinding, listHelperSpecs } from '../../harness/helper-spec.ts'
import { chiefSpecId, isChiefSpec } from '../../harness/chief-spec.ts'
import {
  checkedAgentSpecElevation,
  enforceAgentSpecElevation,
} from '../../harness/facade/lifecycle.ts'
import {
  canReadSessionText,
  canReadTaggedText,
  coordinatesEveryAssistant,
  delegationActor,
  refuseDispatch,
  refuseTextDelivery,
  sessionReplyView,
  type DelegationActor,
} from '../../harness/delegation-guard.ts'
import {
  sensitivityFromTaintTags,
  WITHHELD_RESULT,
  workspaceModeV4Schema,
} from '../../harness/schema.ts'
import type { ChiefToolContext, McpShapeTool, SensitivityLevel } from '../tools.ts'
import { createAntigravityDelegationTools } from './antigravity-delegation-tools.ts'
import { collectInline, waitInline } from './inline-result.ts'

export const READONLY_WORKER_TOOLS_DENY: readonly string[] = [
  'write_file',
  'edit_file',
  'apply_patch',
  'git_commit',
  'git_push',
  'create_draft',
  'submit_draft',
  'execute_external_action',
  'record_reversible_write',
  'define_agent',
  'spawn',
  'harness_spawn',
  'invoke_subagent',
  'send_message',
  'run_workflow',
  'task_create',
  'task_claim',
  'task_update',
  'switch_model',
]

/** The caller behind a Chief tool call: its bound session plus this turn's taint. */
function callerOf(ctx: ChiefToolContext): DelegationActor {
  const turnTaint = ctx.getTurnTaint?.() ?? { maxSensitivity: 'normal' as SensitivityLevel, taintTags: [] }
  const extra = [
    ...turnTaint.taintTags,
    ...(turnTaint.maxSensitivity === 'l4' ? ['l4'] : turnTaint.maxSensitivity === 'unknown' ? ['unknown'] : []),
  ]
  return delegationActor(ctx.sessionId ? ctx.harness?.store.getSession(ctx.sessionId) : null, extra)
}

/** Reads a run the caller is not in, keeping the caller's own clearance over the messages. */
function readForeignBoard(
  ctx: ChiefToolContext,
  runId: string,
  caller: DelegationActor,
  topic: string | undefined,
  limit: number,
) {
  const all = (ctx.harness?.store.readBoardMessages(runId, { topic, limit }) ?? [])
  const messages = all.filter(m => canReadTaggedText(caller, m.taintTags))
  return {
    messages,
    redactedCount: all.length - messages.length,
    mergedTaintTags: [...new Set(messages.flatMap(m => m.taintTags))],
  }
}

export function createHarnessChiefTools(): readonly McpShapeTool[] {
  const listAgentSpecs: McpShapeTool<{ includeDeleted?: boolean }> = {
    name: 'list_agent_specs',
    description: 'List configured reusable AgentSpec definitions for the current owner (synced with ~/.mec/agents/*.md).',
    readOnly: true,
    inputSchema: z.object({ includeDeleted: z.boolean().optional() }).strict(),
    async execute(input, ctx) {
      if (ctx.sessionId) {
        const store = ctx.harness?.store ?? ctx.store.harness
        const self = store.getSession(ctx.sessionId)?.agentSpecId
        const specs = listHelperSpecs(store, ctx.owner)
          .filter(spec => spec.specId !== self && hasHelperBinding(spec))
          .map(spec => ({
            specId: spec.specId,
            name: spec.name,
            description: defaultAssistantDescription(spec),
            workspacePermission: spec.workspacePermission,
          }))
        return { ok: true, count: specs.length, specs }
      }
      if (ctx.agentSpecSync?.listSpecs && !input.includeDeleted) {
        const specs = await ctx.agentSpecSync.listSpecs(ctx.owner)
        return { ok: true, count: specs.length, specs }
      }
      const specs = ctx.harness
        ? ctx.harness.store.listAgentSpecs(ctx.owner, { includeDeleted: input.includeDeleted })
        : ctx.store.harness.listAgentSpecs(ctx.owner, { includeDeleted: input.includeDeleted })
      return { ok: true, count: specs.length, specs }
    },
  }

  const defineAgent: McpShapeTool<DefineAgentToolInput> = {
    name: 'define_agent',
    description: 'Create or update a reusable AgentSpec definition in SQLite and bidirectional Markdown sync.',
    readOnly: false,
    inputSchema: defineAgentToolSchema,
    async execute(input, ctx) {
      if (ctx.origin === 'im_inferred' || ctx.origin === 'system_observation') {
        return { ok: false, blocked: true, invariant: 'I6', reason: 'untrusted_caller_cannot_define_agent_spec' }
      }
      if (input.specId?.trim() === chiefSpecId(ctx.owner)) {
        return { ok: false, blocked: true, invariant: 'I4', reason: 'owner_settings_required' }
      }
      const payload = {
        ...input,
        owner: ctx.owner,
        nowMs: ctx.clock.now().getTime(),
        ...(ctx.runId ? { runId: ctx.runId } : {}),
        ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
      }
      enforceAgentSpecElevation({
        store: ctx.harness?.store ?? ctx.store.harness,
        policyGate: ctx.policyGate ?? ctx.harness?.policyGate,
        owner: ctx.owner,
        specId: input.specId,
        runtimeId: input.runtimeId,
        sandboxTier: input.sandboxTier,
        model: input.model,
        maxSensitivity: input.maxSensitivity,
        firstPartyModel: ctx.firstPartyModel,
        requirePolicyGate: true,
      })
      const spec = ctx.harness
        ? ctx.harness.defineAgent(payload, checkedAgentSpecElevation)
        : ctx.store.harness.upsertAgentSpec(payload)
      ctx.agentSpecSync?.syncDbToFile?.(spec.specId)
      return { ok: true, spec }
    },
  }

  const deleteAgentSpec: McpShapeTool<{ specId: string; soft?: boolean }> = {
    name: 'delete_agent_spec',
    description: 'Delete a reusable AgentSpec definition owned by the current owner.',
    readOnly: false,
    inputSchema: z.object({ specId: z.string().trim().min(1), soft: z.boolean().optional() }).strict(),
    async execute(input, ctx) {
      if (ctx.origin === 'im_inferred' || ctx.origin === 'system_observation') {
        return { ok: false, blocked: true, invariant: 'I6', reason: 'untrusted_caller_cannot_delete_agent_spec' }
      }
      const harnessStore = ctx.harness?.store ?? ctx.store.harness
      const existing = harnessStore.getAgentSpec(input.specId)
      if (!existing || existing.owner !== ctx.owner) {
        return { ok: false, error: `AgentSpec not found: ${input.specId}` }
      }
      if (isChiefSpec(existing)) {
        return { ok: false, blocked: true, invariant: 'I4', reason: 'chief_spec_required' }
      }
      if (!ctx.agentSpecSync?.deleteSpec) return { ok: false, error: 'Assistant deletion is unavailable on this host' }
      const deleted = ctx.agentSpecSync.deleteSpec(input.specId, { soft: input.soft, nowMs: ctx.clock.now().getTime() })
      return { ok: deleted, specId: input.specId }
    },
  }

  const handoffToAgent: McpShapeTool<{
    runId: string; fromSessionId?: string; target: string; reason: string
    payload?: unknown; crossAvatar?: boolean; deliveryKey?: string; autoStart?: boolean
  }> = {
    name: 'handoff_to_agent',
    description: 'Hand off execution from an active run session to another agent session or AgentSpec (5-tier addressing, hop limit & I3 taint checked).',
    readOnly: false,
    inputSchema: z.object({
      runId: z.string().trim().min(1),
      fromSessionId: z.string().trim().min(1).optional(),
      target: z.string().trim().min(1),
      reason: z.string().trim().min(1).max(4_000),
      payload: z.unknown().optional(),
      crossAvatar: z.boolean().optional(),
      deliveryKey: z.string().trim().min(1).max(160).optional(),
      autoStart: z.boolean().optional(),
    }).strict(),
    async execute(input, ctx) {
      if (!ctx.harness) return { ok: false, error: 'HarnessEngine is not configured on this host' }
      const run = ctx.harness.store.getRun(input.runId)
      if (!run || run.owner !== ctx.owner) return { ok: false, error: `Run not found: ${input.runId}` }
      const caller = callerOf(ctx)
      // A program or a helper hands off only from itself, inside its own run, to what it may dispatch.
      const bounded = caller.session && !coordinatesEveryAssistant(caller) ? caller.session : null
      if (bounded && bounded.runId !== run.runId) {
        return { ok: false, blocked: true, invariant: 'I4', reason: `handoff_to_agent refused: run '${run.runId}' is not this session's run` }
      }
      const sessions = ctx.harness.store.listSessions({ runId: run.runId })
      const fromSessionId = bounded?.sessionId
        ?? input.fromSessionId
        ?? sessions.find(s => s.depth === 0 && s.state !== 'stopped')?.sessionId
        ?? sessions.find(s => s.state !== 'stopped')?.sessionId
      if (!fromSessionId) return { ok: false, error: `No active source session found in run '${run.runId}'` }
      const resolved = ctx.harness.resolveAddressingTarget({ runId: run.runId, owner: ctx.owner, target: input.target })
      const refusal = resolved?.session
        ? refuseDispatch(ctx.harness.store, ctx.owner, caller, { action: 'handoff_to_agent', target: resolved.session })
        : refuseDispatch(ctx.harness.store, ctx.owner, caller, { action: 'handoff_to_agent', specId: resolved?.spec?.specId })
      if (refusal) return { ok: false, blocked: true, invariant: 'I4', reason: refusal.reason }
      const turnTaint = ctx.getTurnTaint?.() ?? { maxSensitivity: 'normal' as SensitivityLevel, taintTags: [] }
      if (turnTaint.taintTags.length > 0 || turnTaint.maxSensitivity !== 'normal') {
        ctx.harness.store.addSessionTaint(
          fromSessionId,
          [...turnTaint.taintTags, ...(turnTaint.maxSensitivity === 'l4' ? ['l4'] : turnTaint.maxSensitivity === 'unknown' ? ['unknown'] : [])],
          ctx.clock.now().getTime(),
        )
      }
      return ctx.harness.handoffToAgent({
        runId: run.runId, fromSessionId, target: input.target, reason: input.reason,
        payload: input.payload, crossAvatar: input.crossAvatar, deliveryKey: input.deliveryKey, autoStart: input.autoStart,
      })
    },
  }

  const waitTool: McpShapeTool<{
    runId: string; waitFor: 'board_message' | 'task_done' | 'task_update' | 'session_state' | 'any_event'
    targetSessionId?: string; targetTaskId?: string; targetState?: 'running' | 'waiting' | 'blocked' | 'stopped'
    topic?: string; afterSeq?: number; timeoutMs?: number
  }> = {
    name: 'wait',
    description: 'Zero-token event-driven wait for board_message, task_done, task_update, session_state, or any_event.',
    readOnly: true,
    replay: 'safe',
    inputSchema: z.object({
      runId: z.string().trim().min(1),
      waitFor: z.enum(['board_message', 'task_done', 'task_update', 'session_state', 'any_event']),
      targetSessionId: z.string().trim().min(1).optional(),
      targetTaskId: z.string().trim().min(1).optional(),
      targetState: z.enum(['running', 'waiting', 'blocked', 'stopped']).optional(),
      topic: z.string().trim().min(1).optional(),
      afterSeq: z.number().int().min(0).optional(),
      timeoutMs: z.number().int().min(0).max(30_000).default(5_000),
    }).strict(),
    execute(input, ctx) {
      if (!ctx.harness) return { ok: false, error: 'HarnessEngine is not configured on this host' }
      return ctx.harness.wait({
        runId: input.runId, forSessionId: ctx.sessionId, waitFor: input.waitFor,
        targetSessionId: input.targetSessionId, targetTaskId: input.targetTaskId,
        targetState: input.targetState, topic: input.topic, afterSeq: input.afterSeq, timeoutMs: input.timeoutMs,
      })
    },
  }

  const harnessSpawn: McpShapeTool<{
    runId?: string; runTitle?: string; specId?: string; agentSpecId?: string; role?: string
    runtimeId?: string; model?: string; mode?: 'single' | 'n' | 'tasks' | 'fork'; count?: number
    tasks?: Array<{ taskId?: string; title: string; description?: string; requiredRole?: string; dependsOn?: string[]; requiresVerification?: boolean }>
    workspaceMode?: 'inherit' | 'worktree' | 'microvm' | 'remote'; cwd?: string
    sandboxTier?: 'seatbelt_ro' | 'seatbelt_rw' | 'seatbelt_egress' | 'srt' | 'microvm' | 'ssh_remote'
    readOnly?: boolean; toolsDeny?: string[]
    prompt?: string; autoStart?: boolean; waitForResultMs?: number; requestId?: string
  }> = {
    name: 'harness_spawn',
    description: 'Dynamically create (or reuse) a Harness run and spawn 1 or more subagent sessions (by role or specId across internal, codex, claude, acp, pty, microvm) with I1-I7 guardrails.',
    readOnly: false,
    inputSchema: z.object({
      runId: z.string().trim().min(1).optional(),
      runTitle: z.string().trim().min(1).max(200).optional(),
      specId: z.string().trim().min(1).max(160).optional(),
      agentSpecId: z.string().trim().min(1).max(160).optional(),
      role: z.string().trim().min(1).max(120).optional(),
      runtimeId: z.string().trim().min(1).optional(),
      model: z.string().trim().max(160).optional(),
      mode: z.enum(['single', 'n', 'tasks', 'fork']).default('single'),
      count: z.number().int().min(1).max(8).optional(),
      tasks: z.array(z.object({
        taskId: z.string().trim().min(1).optional(),
        title: z.string().trim().min(1),
        description: z.string().optional(),
        requiredRole: z.string().trim().min(1).optional(),
        dependsOn: z.array(z.string().trim().min(1)).optional(),
        requiresVerification: z.boolean().optional(),
      }).strict()).max(8).optional(),
      workspaceMode: workspaceModeV4Schema.optional(),
      cwd: z.string().trim().min(1).optional(),
      sandboxTier: z.enum(['seatbelt_ro', 'seatbelt_rw', 'seatbelt_egress', 'srt', 'microvm', 'ssh_remote']).optional(),
      readOnly: z.boolean().optional(),
      toolsDeny: z.array(z.string().trim().min(1)).optional(),
      prompt: z.string().min(1).max(8_000).optional(),
      autoStart: z.boolean().optional(),
      waitForResultMs: z.number().int().min(0).max(60_000).optional(),
      requestId: z.string().trim().min(1).max(160).optional(),
    }).strict(),
    async execute(input, ctx) {
      if (!ctx.harness) return { ok: false, error: 'HarnessEngine is not configured on this host' }
      const requestedSpecId = input.agentSpecId ?? input.specId
      const spec = requestedSpecId ? ctx.harness.store.getAgentSpec(requestedSpecId) : null
      if (requestedSpecId && (!spec || spec.owner !== ctx.owner)) {
        return { ok: false, error: `AgentSpec not found: ${requestedSpecId}` }
      }
      const effectiveRole = input.role ?? spec?.role
      if (!effectiveRole) return { ok: false, error: 'role or specId is required' }
      const turnTaint = ctx.getTurnTaint?.() ?? { maxSensitivity: 'normal' as SensitivityLevel, taintTags: [] }
      const targetRunId = input.runId ?? ctx.runId ?? (ctx.sessionId ? ctx.harness.store.getSession(ctx.sessionId)?.runId : undefined)
      const existingRun = targetRunId ? ctx.harness.store.getRun(targetRunId) : null
      let runId: string
      let parentSessionId: string | null = null
      if (existingRun) {
        if (existingRun.owner !== ctx.owner) return { ok: false, error: 'Run owner mismatch' }
        runId = existingRun.runId
        const sessions = ctx.harness.store.listSessions({ runId })
        parentSessionId = sessions.find(s => s.sessionId === ctx.sessionId)?.sessionId
          ?? sessions.find(s => s.depth === 0 && s.state !== 'stopped')?.sessionId ?? null
        if (parentSessionId && (turnTaint.taintTags.length > 0 || turnTaint.maxSensitivity !== 'normal')) {
          ctx.harness.store.addSessionTaint(
            parentSessionId,
            [...turnTaint.taintTags, ...(turnTaint.maxSensitivity === 'l4' ? ['l4'] : turnTaint.maxSensitivity === 'unknown' ? ['unknown'] : [])],
            ctx.clock.now().getTime(),
          )
        }
      } else {
        const started = ctx.harness.startRun({
          owner: ctx.owner,
          title: input.runTitle ?? `Chief: ${effectiveRole}`,
          goal: input.prompt?.slice(0, 400) ?? effectiveRole,
          rootSession: {
            runtimeId: 'internal', role: 'chief_coordinator',
            maxSensitivity: turnTaint.maxSensitivity, taintTags: [...turnTaint.taintTags], autonomy: 'ask',
          },
        })
        runId = started.run.runId
        parentSessionId = started.rootSession?.sessionId ?? null
      }

      const runtimeId = input.runtimeId ?? spec?.runtimeId
      const shouldStart = input.autoStart ?? Boolean(input.prompt?.trim())
      const enforceReadOnly = input.readOnly === true
      const effectiveSandboxTier = enforceReadOnly ? 'seatbelt_ro' : input.sandboxTier
      const effectiveToolsDeny = enforceReadOnly
        ? [...new Set([...(input.toolsDeny ?? []), ...READONLY_WORKER_TOOLS_DENY])]
        : input.toolsDeny
      const autoRequireVerification =
        (input.mode ?? 'single') === 'tasks' && ctx.intentPlan?.requiresVerification === true
      const effectiveTasks = input.tasks?.map((t) => {
        if (t.requiresVerification !== undefined) return t
        const isVerifierTask = (t.requiredRole ?? effectiveRole).toLowerCase().includes('verif')
        return autoRequireVerification && !isVerifierTask
          ? { ...t, requiresVerification: true }
          : t
      })
      const spawned = await ctx.harness.spawn({
        runId, parentSessionId, source: 'agent', mode: input.mode ?? 'single', count: input.count, tasks: effectiveTasks,
        ...(requestedSpecId ? { agentSpecId: requestedSpecId } : {}),
        ...(runtimeId ? { runtimeId } : {}),
        model: input.model, role: effectiveRole, workspaceMode: input.workspaceMode, cwd: input.cwd,
        sandboxTier: effectiveSandboxTier,
        ...(enforceReadOnly ? { readOnly: true } : {}),
        ...(effectiveToolsDeny && effectiveToolsDeny.length > 0 ? { toolsDeny: effectiveToolsDeny } : {}),
        ...(turnTaint.taintTags.length > 0 ? { taintTags: [...turnTaint.taintTags] } : {}),
        ...(turnTaint.maxSensitivity !== 'normal' ? { maxSensitivity: turnTaint.maxSensitivity } : {}),
        prompt: input.prompt, autoStart: shouldStart, postResultToBoard: true, requestId: input.requestId,
      })

      const waitMs = shouldStart ? (input.waitForResultMs ?? 0) : 0
      if (waitMs > 0) {
        await Promise.all(spawned.sessions.map(s => waitInline(ctx, ctx.harness!, s.sessionId, waitMs)))
      }

      const latestSessions = spawned.sessions.map(s => ctx.harness!.store.getSession(s.sessionId) ?? s)
      if (!spawned.deduplicated) for (const s of latestSessions) collectInline(ctx, s, waitMs)
      const boardMessages = parentSessionId
        ? ctx.harness.readBoard({ runId, sessionId: parentSessionId, limit: 20 }).messages
        : ctx.harness.store.readBoardMessages(runId, { limit: 20 })
      for (const m of boardMessages) {
        const msgSens = sensitivityFromTaintTags(m.taintTags, 'normal')
        if (msgSens !== 'normal' || m.taintTags.length > 0) ctx.onTaintObserved?.(msgSens, m.taintTags)
        ctx.onMemoryCitation?.({ trustTag: m.trustTag, sensitivity: msgSens, sourceRef: `board:${m.msgId}` })
      }
      const caller = callerOf(ctx)
      return {
        ok: true,
        runId,
        sessions: latestSessions.map(s => {
          const view = sessionReplyView(caller, s)
          return {
            sessionId: s.sessionId, agentSpecId: s.agentSpecId, role: s.role, runtimeId: s.runtimeId,
            model: s.model, state: s.state, summary: view.summary, blockedReason: s.blockedReason,
            worktreePath: s.worktreePath, pid: s.pid, usedTokens: s.usedTokens,
            ...(view.withheld ? { withheld: view.withheld } : {}),
          }
        }),
        tasks: spawned.tasks,
        boardMessages: boardMessages.map(m => ({
          msgId: m.msgId, fromSessionId: m.fromSessionId, topic: m.topic,
          body: m.body.slice(0, 1000), trustTag: m.trustTag, taintTags: m.taintTags,
        })),
      }
    },
  }

  const harnessBoard: McpShapeTool<{
    runId: string; action: 'read' | 'post'; body?: string; topic?: string; toSessionId?: string; limit?: number
  }> = {
    name: 'harness_board',
    description: 'Read or post messages on a shared Harness run message board (inherits sender taint tags).',
    readOnly: false,
    inputSchema: z.object({
      runId: z.string().trim().min(1),
      action: z.enum(['read', 'post']),
      body: z.string().min(1).max(4_000).optional(),
      topic: z.string().trim().min(1).max(120).optional(),
      toSessionId: z.string().trim().min(1).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }).strict(),
    execute(input, ctx) {
      if (!ctx.harness) return { ok: false, error: 'HarnessEngine is not configured on this host' }
      const run = ctx.harness.store.getRun(input.runId)
      if (!run || run.owner !== ctx.owner) return { ok: false, error: `Run not found: ${input.runId}` }
      const turnTaint = ctx.getTurnTaint?.() ?? { maxSensitivity: 'normal' as SensitivityLevel, taintTags: [] }
      const sessions = ctx.harness.store.listSessions({ runId: run.runId })
      // Read and post as the calling session, so redaction uses its own clearance.
      const actor = sessions.find(s => s.sessionId === ctx.sessionId) ?? sessions.find(s => s.depth === 0) ?? sessions[0]
      const caller = callerOf(ctx)
      const foreignRun = Boolean(ctx.sessionId) && actor?.sessionId !== ctx.sessionId
      if (foreignRun && !coordinatesEveryAssistant(caller)) {
        // Falling back to a session of the run would read with that session's clearance, not the caller's.
        return { ok: false, blocked: true, invariant: 'I4', reason: `Board refused: this session is not in run '${run.runId}'` }
      }
      if (input.action === 'post') {
        if (!input.body) return { ok: false, error: 'body is required for post' }
        if (!actor) return { ok: false, error: 'No session exists in run to post from' }
        const extraTags = [...turnTaint.taintTags, ...(turnTaint.maxSensitivity === 'l4' ? ['l4'] : turnTaint.maxSensitivity === 'unknown' ? ['unknown'] : [])]
        const posted = ctx.harness.postBoard({
          runId: run.runId, fromSessionId: actor.sessionId, toSessionId: input.toSessionId ?? null,
          topic: input.topic ?? 'general', body: input.body, ...(extraTags.length > 0 ? { taintTags: extraTags } : {}),
        })
        return { ok: true, message: posted }
      }
      if (!actor) return { ok: true, runId: run.runId, messages: [] }
      // The owner's own agent reaches another run's board, but still reads it with its own clearance.
      const readRes = foreignRun
        ? readForeignBoard(ctx, run.runId, caller, input.topic, input.limit ?? 30)
        : ctx.harness.readBoard({ runId: run.runId, sessionId: actor.sessionId, topic: input.topic, limit: input.limit ?? 30 })
      for (const m of readRes.messages) {
        const msgSens = sensitivityFromTaintTags(m.taintTags, 'normal')
        if (msgSens !== 'normal' || m.taintTags.length > 0) ctx.onTaintObserved?.(msgSens, m.taintTags)
        ctx.onMemoryCitation?.({ trustTag: m.trustTag, sensitivity: msgSens, sourceRef: `board:${m.msgId}` })
      }
      return {
        ok: true, runId: run.runId, messages: readRes.messages, mergedTaintTags: readRes.mergedTaintTags,
        ...(readRes.redactedCount > 0 ? { redactedCount: readRes.redactedCount, withheld: WITHHELD_RESULT } : {}),
      }
    },
  }

  const harnessControl: McpShapeTool<{
    action: 'list_runs' | 'steer' | 'interrupt' | 'switch_model' | 'stop_run' | 'resume' | 'kill'
    runId?: string; sessionId?: string; message?: string; prompt?: string; reason?: string; targetModel?: string; cascadeChildren?: boolean
  }> = {
    name: 'harness_control',
    description: 'Inspect active Harness runs/sessions, steer/interrupt/resume/kill a worker, hot-switch model (I3 taint-checked), or trigger cascade Stop.',
    readOnly: false,
    inputSchema: z.object({
      action: z.enum(['list_runs', 'steer', 'interrupt', 'switch_model', 'stop_run', 'resume', 'kill']),
      runId: z.string().trim().min(1).optional(),
      sessionId: z.string().trim().min(1).optional(),
      message: z.string().trim().min(1).max(4_000).optional(),
      prompt: z.string().trim().min(1).max(4_000).optional(),
      reason: z.string().trim().min(1).max(400).optional(),
      targetModel: z.string().trim().min(1).max(160).optional(),
      cascadeChildren: z.boolean().optional(),
    }).strict(),
    async execute(input, ctx) {
      if (!ctx.harness) return { ok: false, error: 'HarnessEngine is not configured on this host' }
      const caller = callerOf(ctx)
      if (input.action === 'list_runs') {
        return {
          ok: true,
          runs: ctx.harness.store.listRuns({ owner: ctx.owner, limit: 20 }).map(r => ({
            runId: r.runId, title: r.title, state: r.state, outboxFrozen: r.outboxFrozen,
            sessions: ctx.harness!.store.listSessions({ runId: r.runId }).map(s => {
              const view = sessionReplyView(caller, s)
              return {
                sessionId: s.sessionId, role: s.role, runtimeId: s.runtimeId, model: s.model, state: s.state,
                summary: view.summary, ...(view.withheld ? { withheld: view.withheld } : {}),
              }
            }),
          })),
        }
      }
      if (input.action === 'stop_run') {
        if (!input.runId) return { ok: false, error: 'runId is required' }
        const run = ctx.harness.store.getRun(input.runId)
        if (!run || run.owner !== ctx.owner) return { ok: false, error: 'Run not found' }
        if (caller.session && run.runId !== caller.session.runId && !coordinatesEveryAssistant(caller)) {
          return { ok: false, blocked: true, invariant: 'I4', reason: `stop_run refused: run '${run.runId}' is not this session's run` }
        }
        const stopped = await ctx.harness.stopRun(run.runId, input.reason ?? input.message ?? 'Stopped by Chief')
        return { ok: true, run: stopped.run, stoppedCount: stopped.stoppedSessions.length }
      }
      if (!input.sessionId) return { ok: false, error: 'sessionId is required' }
      const sess = ctx.harness.store.getSession(input.sessionId)
      const parentRun = sess ? ctx.harness.store.getRun(sess.runId) : null
      if (!sess || !parentRun || parentRun.owner !== ctx.owner) return { ok: false, error: 'Session not found' }
      const refusedDispatch = refuseDispatch(ctx.harness.store, ctx.owner, caller, { action: input.action, target: sess })
      if (refusedDispatch) return { ok: false, blocked: true, invariant: 'I4', reason: refusedDispatch.reason }
      const resumePrompt = input.prompt ?? input.message
      const carriesText = input.action === 'steer' || (input.action === 'resume' && Boolean(resumePrompt))
      if (carriesText || input.action === 'resume') {
        const refusedText = refuseTextDelivery(ctx.harness.store, caller, sess)
        if (refusedText) return { ok: false, blocked: true, invariant: 'I3', loophole: 'L2', reason: refusedText.reason }
      }
      if (input.action === 'steer') {
        if (!input.message) return { ok: false, error: 'message is required' }
        return { ok: true, session: sessionReplyView(caller, await ctx.harness.steerSession(sess.sessionId, input.message, 'steer')) }
      }
      if (input.action === 'interrupt') {
        const session = await ctx.harness.interruptSession(sess.sessionId, input.reason ?? input.message ?? 'Interrupted by Chief')
        return { ok: true, session: sessionReplyView(caller, session) }
      }
      if (input.action === 'resume') {
        const session = await ctx.harness.resumeSession(sess.sessionId, { ...(resumePrompt ? { prompt: resumePrompt } : {}) })
        return { ok: true, session: sessionReplyView(caller, session) }
      }
      if (input.action === 'kill') {
        const killed = await ctx.harness.killSession(sess.sessionId, { reason: input.reason ?? input.message ?? 'Killed by Chief', cascadeChildren: input.cascadeChildren })
        return { ok: true, killedSessions: killed.map(s => sessionReplyView(caller, s)) }
      }
      if (!input.targetModel) return { ok: false, error: 'targetModel is required' }
      const switched = ctx.harness.switchModel({ sessionId: sess.sessionId, targetModel: input.targetModel })
      return { ok: true, session: sessionReplyView(caller, switched) }
    },
  }

  return [
    ...createAntigravityDelegationTools(),
    listAgentSpecs as McpShapeTool,
    defineAgent as McpShapeTool,
    deleteAgentSpec as McpShapeTool,
    handoffToAgent as McpShapeTool,
    waitTool as McpShapeTool,
    harnessSpawn as McpShapeTool,
    harnessBoard as McpShapeTool,
    harnessControl as McpShapeTool,
  ]
}
