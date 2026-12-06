import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { SensitivityLevel } from '../chief/tools.ts'
import { messageRefSchema, participantRefSchema, sendModes, streamSchema, type Ref } from '../domain.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import {
  extractMemoryTrustTags,
  TRUST_TAGS,
  type MemoryCitation,
  type MemoryCitationLike,
  type TrustTag,
} from '../knowledge/trust.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import { OutboundError, type OutboundIntentRecord } from '../outbound/intents.ts'
import type { SuperAgentStore } from '../storage/super-agent.ts'
import { resolveToolReplayPolicy, type HarnessLoopTool, type ToolReplayPolicy } from './agent-loop.ts'
import { HarnessPolicyError, type HarnessEngine, type RegisteredEngineTool } from './engine.ts'
import {
  harnessStateSchema,
  isExternalCliRuntime,
  isSensitivityPermitted,
  maxSensitivityLevel,
  providerCeilingSchema,
  sandboxTierSchema,
  sensitivityFromTaintTags,
  spawnModeSchema,
  spawnSourceSchema,
  taskStatusSchema,
  trustTagSchema,
  workflowModeSchema,
  workspaceModeSchema,
  type HarnessSession,
  type SpawnSource,
} from './schema.ts'

export interface HarnessToolContext {
  readonly runId: string
  readonly owner: string
  readonly sessionId?: string
  readonly source?: SpawnSource
  readonly isAgentTurn?: boolean
  readonly previousResult?: unknown
  readonly dualBrain?: DualBrainKB
  readonly outboundGate?: OutboundGate
  readonly superAgentStore?: SuperAgentStore
  readonly streamSensitivity?: (stream: Ref) => SensitivityLevel
  readonly memoryCitations?: readonly MemoryCitationLike[]
  readonly onMemoryCitation?: (citation: MemoryCitation) => void
  readonly getCitedMemoryTrustTags?: () => readonly TrustTag[]
}

export interface HarnessTool<I = unknown, O = unknown> {
  readonly name: string
  readonly description: string
  readonly inputSchema: z.ZodType<I, z.ZodTypeDef, unknown>
  readonly readOnly: boolean
  readonly replay?: ToolReplayPolicy
  execute(input: I, ctx: HarnessToolContext): Promise<O> | O
}

const defineAgentSchema = z.object({
  specId: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1),
  role: z.string().trim().min(1),
  runtimeId: z.string().trim().min(1),
  model: z.string().trim().optional(),
  sandboxTier: sandboxTierSchema.default('seatbelt_ro'),
  maxSensitivity: providerCeilingSchema.default('normal'),
  systemPrompt: z.string().default(''),
  tools: z.array(z.string().trim().min(1)).default([]),
}).strict()

const spawnTaskShardSchema = z.object({
  taskId: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1),
  description: z.string().optional(),
  requiredRole: z.string().trim().min(1).optional(),
  dependsOn: z.array(z.string().trim().min(1)).optional(),
}).strict()

const spawnSchema = z.object({
  mode: spawnModeSchema,
  count: z.number().int().min(1).max(32).optional(),
  tasks: z.array(spawnTaskShardSchema).optional(),
  agentSpecId: z.string().trim().min(1).optional(),
  runtimeId: z.string().trim().min(1).optional(),
  model: z.string().trim().optional(),
  providerCeiling: providerCeilingSchema.optional(),
  role: z.string().trim().min(1).optional(),
  workspaceMode: workspaceModeSchema.default('inherit'),
  cwd: z.string().trim().min(1).optional(),
  sandboxTier: sandboxTierSchema.optional(),
  nativeSessionId: z.string().trim().min(1).nullable().optional(),
  taintTags: z.array(z.string().trim().min(1)).optional(),
  maxSensitivity: providerCeilingSchema.optional(),
  sendMode: z.enum(sendModes).optional(),
  budgetTokens: z.number().int().min(0).optional(),
  summary: z.string().optional(),
  prompt: z.string().min(1).max(16_000).optional(),
  systemPrompt: z.string().max(16_000).optional(),
  autoStart: z.boolean().optional(),
  maxTurns: z.number().int().min(1).max(20).optional(),
  postResultToBoard: z.boolean().optional(),
  requestId: z.string().trim().min(1).max(160).optional(),
  source: spawnSourceSchema.optional(),
  parentSessionId: z.string().trim().min(1).nullable().optional(),
  skipCanaryProbe: z.boolean().optional(),
}).strict()

const postBoardSchema = z.object({
  fromSessionId: z.string().trim().min(1).optional(),
  toSessionId: z.string().trim().min(1).nullable().optional(),
  topic: z.string().trim().min(1).optional(),
  body: z.string().min(1),
  trustTag: trustTagSchema.optional(),
  taintTags: z.array(z.string().trim().min(1)).optional(),
}).strict()

const readBoardSchema = z.object({
  sessionId: z.string().trim().min(1).optional(),
  topic: z.string().trim().min(1).optional(),
  sinceMs: z.number().int().optional(),
  unackedOnly: z.boolean().optional(),
  ack: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).optional(),
}).strict()

const messageAgentSchema = z.object({
  fromSessionId: z.string().trim().min(1).optional(),
  toSessionId: z.string().trim().min(1),
  topic: z.string().trim().min(1).default('direct'),
  body: z.string().min(1),
  trustTag: trustTagSchema.optional(),
  taintTags: z.array(z.string().trim().min(1)).optional(),
}).strict()

const waitSchema = z.object({
  waitFor: z.enum(['board_message', 'task_done', 'task_update', 'session_state', 'any_event']),
  forSessionId: z.string().trim().min(1).optional(),
  targetSessionId: z.string().trim().min(1).optional(),
  targetTaskId: z.string().trim().min(1).optional(),
  targetState: harnessStateSchema.optional(),
  topic: z.string().trim().min(1).optional(),
  afterSeq: z.number().int().min(0).optional(),
  timeoutMs: z.number().int().min(0).max(300_000).optional(),
}).strict()

const taskCreateSchema = z.object({
  taskId: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1),
  description: z.string().optional(),
  requiredRole: z.string().trim().min(1).nullable().optional(),
  dependsOn: z.array(z.string().trim().min(1)).optional(),
}).strict()

const taskClaimSchema = z.object({
  taskId: z.string().trim().min(1),
  sessionId: z.string().trim().min(1).optional(),
  expectedVersion: z.number().int().min(1).optional(),
}).strict()

const taskUpdateSchema = z.object({
  taskId: z.string().trim().min(1),
  expectedVersion: z.number().int().min(1),
  status: taskStatusSchema.optional(),
  resultSummary: z.string().nullable().optional(),
  claimedBySessionId: z.string().trim().min(1).nullable().optional(),
}).strict()

const steerSchema = z.object({
  sessionId: z.string().trim().min(1),
  message: z.string().min(1),
  action: z.enum(['steer', 'conclude_now', 'rethink', 'interrupt']).default('steer'),
}).strict()

const interruptSchema = z.object({
  sessionId: z.string().trim().min(1),
  reason: z.string().trim().min(1).optional(),
}).strict()

const switchModelSchema = z.object({
  sessionId: z.string().trim().min(1).optional(),
  targetModel: z.string().trim().min(1),
  targetProviderCeiling: providerCeilingSchema.optional(),
}).strict()

const killSchema = z.object({
  sessionId: z.string().trim().min(1),
  reason: z.string().trim().min(1).optional(),
  cascadeChildren: z.boolean().default(true),
}).strict()

const runWorkflowSchema = z.object({
  mode: workflowModeSchema,
  steps: z.array(z.object({
    id: z.string().trim().min(1).optional(),
    tool: z.string().trim().min(1),
    args: z.record(z.unknown()).optional(),
  }).strict()).min(1),
}).strict()

const queryKbSchema = z.object({
  query: z.string().trim().min(1).max(300),
  limit: z.number().int().min(1).max(20).optional(),
}).strict()

const harnessCreateDraftSchema = z.object({
  target: streamSchema,
  targetKind: z.enum(['dm', 'group', 'topic', 'agent']),
  text: z.string().trim().min(1).max(2000),
  replyTo: messageRefSchema.optional(),
  project: z.string().trim().min(1).max(120).optional(),
  sourceRef: z.string().trim().min(1).max(256),
  audience: z.array(participantRefSchema).default([]),
  actionKind: z.enum(['message', 'business_write', 'git_push_or_mr']).optional(),
  contextScopeKey: z.string().trim().min(1).max(256).optional(),
  ownerHasSentToTarget: z.boolean().optional(),
  ownerHasPostedInTarget: z.boolean().optional(),
  requestedSendMode: z.enum(sendModes).optional(),
  contactRef: z.string().trim().min(1).optional(),
  category: z.string().trim().min(1).optional(),
  memoryTrustTags: z.array(z.enum(TRUST_TAGS)).optional(),
}).strict()

export interface HarnessToolset {
  readonly tools: readonly HarnessTool[]
  readonly byName: ReadonlyMap<string, HarnessTool>
  invoke(name: string, rawArgs: unknown, ctx: HarnessToolContext): Promise<unknown>
  toLoopTools(ctx: HarnessToolContext): HarnessLoopTool[]
}

function registerAsEngineTool<I, O>(
  engine: HarnessEngine,
  tool: HarnessTool<I, O>,
  defaultOwner: string,
): void {
  const registered: RegisteredEngineTool<Record<string, unknown>, O> = {
    name: tool.name,
    description: tool.description,
    readOnly: tool.readOnly,
    acceptsPreviousResult: false,
    execute(rawArgs, invCtx) {
      const parsed = tool.inputSchema.parse(rawArgs)
      const run = engine.store.getRun(invCtx.runId)
      const isAgentTurn = invCtx.isAgentTurn ?? (invCtx.source !== 'owner_ui')
      return tool.execute(parsed, {
        runId: invCtx.runId,
        owner: run?.owner ?? defaultOwner,
        sessionId: invCtx.sessionId,
        source: isAgentTurn ? 'agent' : invCtx.source,
        isAgentTurn,
        previousResult: invCtx.previousResult,
      })
    },
  }
  engine.registerTool(registered)
}

function requireBoundSessionId(ctx: HarnessToolContext, toolName: string): string {
  if (!ctx.sessionId) {
    throw new Error(`${toolName} requires bound ctx.sessionId during agent turns`)
  }
  return ctx.sessionId
}

function isSameOrDescendantSession(
  engine: HarnessEngine,
  ancestorId: string,
  target: HarnessSession,
): boolean {
  let cursor: HarnessSession | null = target
  const visited = new Set<string>()
  while (cursor) {
    if (cursor.sessionId === ancestorId) return true
    if (visited.has(cursor.sessionId) || !cursor.parentSessionId) return false
    visited.add(cursor.sessionId)
    cursor = engine.store.getSession(cursor.parentSessionId)
  }
  return false
}

function assertControlAuthorization(
  engine: HarnessEngine,
  ctx: HarnessToolContext,
  targetSessionId: string,
  toolName: 'steer' | 'interrupt' | 'kill',
): { target: HarnessSession; caller: HarnessSession | null } {
  const target = engine.store.getSession(targetSessionId)
  if (!target) {
    throw new HarnessPolicyError('not_found', 'I5', `Session not found: ${targetSessionId}`)
  }
  if (target.runId !== ctx.runId) {
    throw new HarnessPolicyError(
      'privilege_escalation',
      'I4',
      `${toolName} blocked: target session '${targetSessionId}' belongs to a different run`,
    )
  }
  if (ctx.isAgentTurn !== true) {
    return { target, caller: ctx.sessionId ? engine.store.getSession(ctx.sessionId) : null }
  }
  const callerId = requireBoundSessionId(ctx, toolName)
  const caller = engine.store.getSession(callerId)
  if (!caller || caller.runId !== ctx.runId) {
    throw new HarnessPolicyError('not_found', 'I4', `Caller session not found in run: ${callerId}`)
  }
  if (!isSameOrDescendantSession(engine, callerId, target)) {
    throw new HarnessPolicyError(
      'privilege_escalation',
      'I4',
      `${toolName} blocked: session '${callerId}' can only control itself or its descendant sessions`,
    )
  }
  return { target, caller }
}

export function createHarnessTools(
  engine: HarnessEngine,
  opts: {
    defaultOwner?: string
    registerOnEngine?: boolean
    dualBrain?: DualBrainKB
    outboundGate?: OutboundGate
    superAgentStore?: SuperAgentStore
    streamSensitivity?: (stream: Ref) => SensitivityLevel
  } = {},
): HarnessToolset {
  const defaultOwner = opts.defaultOwner ?? 'owner'
  const sessionCitations = new Map<string, Set<TrustTag>>()

  const citationKey = (ctx: HarnessToolContext): string =>
    `${ctx.runId}:${ctx.sessionId ?? '_run'}`

  const recordSessionTrustTag = (ctx: HarnessToolContext, tag: TrustTag, citation?: MemoryCitation): void => {
    const key = citationKey(ctx)
    let bucket = sessionCitations.get(key)
    if (!bucket) {
      bucket = new Set<TrustTag>()
      sessionCitations.set(key, bucket)
    }
    bucket.add(tag)
    if (citation) {
      ctx.onMemoryCitation?.(citation)
    }
  }

  const collectAllTrustTags = (
    ctx: HarnessToolContext,
    explicitTags?: readonly TrustTag[],
  ): TrustTag[] => {
    const tags = new Set<TrustTag>([
      ...(explicitTags ?? []),
      ...extractMemoryTrustTags(ctx.memoryCitations ?? []),
      ...(ctx.getCitedMemoryTrustTags?.() ?? []),
      ...(sessionCitations.get(citationKey(ctx)) ?? []),
    ])
    return [...tags].sort()
  }

  const defineAgent: HarnessTool<z.infer<typeof defineAgentSchema>> = {
    name: 'define_agent',
    description: 'Register or update a reusable SuperAgentSpec/AgentSpec definition.',
    inputSchema: defineAgentSchema,
    readOnly: false,
    execute(input, ctx) {
      return engine.defineAgent({
        runId: ctx.runId,
        specId: input.specId,
        owner: ctx.owner,
        name: input.name,
        role: input.role,
        runtimeId: input.runtimeId,
        model: input.model,
        sandboxTier: input.sandboxTier,
        maxSensitivity: input.maxSensitivity,
        systemPrompt: input.systemPrompt,
        tools: input.tools,
      })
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
        agentSpecId: input.agentSpecId,
        runtimeId: input.runtimeId,
        model: input.model,
        providerCeiling: isAgent ? undefined : input.providerCeiling,
        role: input.role,
        workspaceMode: input.workspaceMode,
        cwd: input.cwd,
        sandboxTier: input.sandboxTier,
        nativeSessionId: input.nativeSessionId,
        taintTags: input.taintTags,
        maxSensitivity: input.maxSensitivity,
        sendMode: input.sendMode,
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

  const postBoard: HarnessTool<z.infer<typeof postBoardSchema>> = {
    name: 'post_board',
    description: 'Post a structured message to the shared run board (automatically stamps sender taint tags).',
    inputSchema: postBoardSchema,
    readOnly: false,
    execute(input, ctx) {
      const fromSessionId = ctx.isAgentTurn === true
        ? requireBoundSessionId(ctx, 'post_board')
        : (input.fromSessionId ?? ctx.sessionId)
      if (!fromSessionId) {
        throw new Error('post_board requires fromSessionId or active ctx.sessionId')
      }
      return engine.postBoard({
        runId: ctx.runId,
        fromSessionId,
        toSessionId: input.toSessionId ?? null,
        topic: input.topic,
        body: input.body,
        trustTag: input.trustTag,
        taintTags: input.taintTags,
      })
    },
  }

  const readBoard: HarnessTool<z.infer<typeof readBoardSchema>> = {
    name: 'read_board',
    description: 'Read shared board messages for a session (enforces taint propagation and L4 board isolation).',
    inputSchema: readBoardSchema,
    readOnly: true,
    // Fail-closed: `ack: true` mutates `acked_at`, so crash recovery must never blind-replay and drop unacked rows.
    replay: 'unsafe',
    execute(input, ctx) {
      const sessionId = ctx.isAgentTurn === true
        ? requireBoundSessionId(ctx, 'read_board')
        : (input.sessionId ?? ctx.sessionId)
      if (!sessionId) {
        throw new Error('read_board requires sessionId or active ctx.sessionId')
      }
      const res = engine.readBoard({
        runId: ctx.runId,
        sessionId,
        topic: input.topic,
        sinceMs: input.sinceMs,
        unackedOnly: input.unackedOnly,
        ack: input.ack,
        limit: input.limit,
      })
      for (const msg of res.messages) {
        recordSessionTrustTag(
          { ...ctx, sessionId },
          msg.trustTag,
          { trustTag: msg.trustTag, sourceRef: `board:${msg.msgId}` },
        )
      }
      return res
    },
  }

  const messageAgent: HarnessTool<z.infer<typeof messageAgentSchema>> = {
    name: 'message_agent',
    description: 'Send a direct board message to a specific peer or child session.',
    inputSchema: messageAgentSchema,
    readOnly: false,
    execute(input, ctx) {
      const fromSessionId = ctx.isAgentTurn === true
        ? requireBoundSessionId(ctx, 'message_agent')
        : (input.fromSessionId ?? ctx.sessionId)
      if (!fromSessionId) {
        throw new Error('message_agent requires fromSessionId or active ctx.sessionId')
      }
      return engine.postBoard({
        runId: ctx.runId,
        fromSessionId,
        toSessionId: input.toSessionId,
        topic: input.topic,
        body: input.body,
        trustTag: input.trustTag,
        taintTags: input.taintTags,
      })
    },
  }

  const waitTool: HarnessTool<z.infer<typeof waitSchema>> = {
    name: 'wait',
    description: 'Zero-token async wait on board messages, task updates, or child session state transitions.',
    inputSchema: waitSchema,
    readOnly: true,
    // Fail-closed: long-blocking wait must not auto-block startup recovery for up to 300s.
    replay: 'unsafe',
    execute(input, ctx) {
      return engine.wait({
        runId: ctx.runId,
        forSessionId: input.forSessionId ?? ctx.sessionId,
        waitFor: input.waitFor,
        targetSessionId: input.targetSessionId,
        targetTaskId: input.targetTaskId,
        targetState: input.targetState,
        topic: input.topic,
        afterSeq: input.afterSeq,
        timeoutMs: input.timeoutMs,
      })
    },
  }

  const taskCreate: HarnessTool<z.infer<typeof taskCreateSchema>> = {
    name: 'task_create',
    description: 'Create a shared task node in the run task DAG.',
    inputSchema: taskCreateSchema,
    readOnly: false,
    execute(input, ctx) {
      return engine.createTask({
        taskId: input.taskId,
        runId: ctx.runId,
        sessionId: ctx.sessionId,
        title: input.title,
        description: input.description,
        requiredRole: input.requiredRole,
        dependsOn: input.dependsOn,
      })
    },
  }

  const taskClaim: HarnessTool<z.infer<typeof taskClaimSchema>> = {
    name: 'task_claim',
    description: 'Atomically claim an open task using optimistic CAS on version.',
    inputSchema: taskClaimSchema,
    readOnly: false,
    execute(input, ctx) {
      const sessionId = ctx.isAgentTurn === true
        ? requireBoundSessionId(ctx, 'task_claim')
        : (input.sessionId ?? ctx.sessionId)
      if (!sessionId) {
        throw new Error('task_claim requires sessionId or active ctx.sessionId')
      }
      return engine.claimTask({
        runId: ctx.runId,
        taskId: input.taskId,
        sessionId,
        expectedVersion: input.expectedVersion,
      })
    },
  }

  const taskUpdate: HarnessTool<z.infer<typeof taskUpdateSchema>> = {
    name: 'task_update',
    description: 'Atomically update a shared task status/result using optimistic CAS on expectedVersion.',
    inputSchema: taskUpdateSchema,
    readOnly: false,
    execute(input, ctx) {
      return engine.updateTask({
        runId: ctx.runId,
        taskId: input.taskId,
        sessionId: ctx.sessionId,
        expectedVersion: input.expectedVersion,
        status: input.status,
        resultSummary: input.resultSummary,
        claimedBySessionId: input.claimedBySessionId,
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
      if (caller && input.action !== 'interrupt') {
        const callerSens = sensitivityFromTaintTags(caller.taintTags, caller.maxSensitivity)
        if (callerSens === 'l4' && isExternalCliRuntime(target.runtimeId)) {
          throw new HarnessPolicyError(
            'taint_violation',
            'I3',
            `Loophole 2 blocked: L4-tainted session '${caller.sessionId}' cannot steer external CLI session '${target.sessionId}'`,
            'L2',
          )
        }
        if (!isSensitivityPermitted(callerSens, target.providerCeiling)) {
          throw new HarnessPolicyError(
            'taint_violation',
            'I3',
            `Loophole 2 blocked: caller sensitivity '${callerSens}' exceeds target ceiling '${target.providerCeiling}'`,
            'L2',
          )
        }
        if (caller.taintTags.length > 0 || callerSens !== 'normal') {
          engine.store.addSessionTaint(
            target.sessionId,
            [...caller.taintTags, ...(callerSens === 'l4' ? ['l4'] : callerSens === 'unknown' ? ['unknown'] : [])],
          )
        }
      }
      return engine.steerSession(input.sessionId, input.message, input.action)
    },
  }

  const interruptTool: HarnessTool<z.infer<typeof interruptSchema>> = {
    name: 'interrupt',
    description: 'Interrupt an active session and transition it to waiting.',
    inputSchema: interruptSchema,
    readOnly: false,
    execute(input, ctx) {
      assertControlAuthorization(engine, ctx, input.sessionId, 'interrupt')
      return engine.interruptSession(input.sessionId, input.reason)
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
      return engine.switchModel({
        sessionId,
        targetModel: input.targetModel,
        targetProviderCeiling: isAgent ? undefined : input.targetProviderCeiling,
      })
    },
  }

  const killTool: HarnessTool<z.infer<typeof killSchema>> = {
    name: 'kill',
    description: 'Terminate a session (and optionally its child subtree) cleanly.',
    inputSchema: killSchema,
    readOnly: false,
    execute(input, ctx) {
      assertControlAuthorization(engine, ctx, input.sessionId, 'kill')
      return engine.killSession(input.sessionId, {
        reason: input.reason,
        cascadeChildren: input.cascadeChildren,
      })
    },
  }

  const runWorkflowTool: HarnessTool<z.infer<typeof runWorkflowSchema>> = {
    name: 'run_workflow',
    description: 'Run a code-orchestrated parallel or pipeline workflow strictly over registered engine tools.',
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
        steps: input.steps,
      })
    },
  }

  const queryKbTool: HarnessTool<z.infer<typeof queryKbSchema>> = {
    name: 'query_kb',
    description: 'Search the DualBrain living knowledge base (enforces Loophole 6 brain isolation and tracks citation trustTags for Loophole 5).',
    inputSchema: queryKbSchema,
    readOnly: true,
    async execute(input, ctx) {
      const dualBrain = ctx.dualBrain ?? opts.dualBrain
      if (!dualBrain) {
        return { available: false, citations: [], memoryTrustTags: [] }
      }
      const session = ctx.sessionId ? engine.store.getSession(ctx.sessionId) : null
      const caller = session && session.runtimeId === 'internal' && session.maxSensitivity === 'l4'
        ? 'owner'
        : 'external'
      const maxSensitivity: SensitivityLevel = caller === 'external'
        ? 'normal'
        : (session?.maxSensitivity ?? 'normal')
      const brief = await dualBrain.brief(input.query, {
        owner: ctx.owner,
        caller,
        maxSensitivity,
        limit: input.limit ?? 6,
        sessionId: ctx.sessionId,
      })
      for (const c of brief.citations) {
        recordSessionTrustTag(ctx, c.trustTag, {
          trustTag: c.trustTag,
          sensitivity: c.sensitivity,
          brain: c.brain,
          slug: c.slug,
          sourceRef: c.sourceRef,
        })
      }
      return brief
    },
  }

  const createDraftTool: HarnessTool<z.infer<typeof harnessCreateDraftSchema>> = {
    name: 'create_draft',
    description: 'Create an OutboundGate draft from a harness session, propagating cited KB memoryTrustTags (Loophole 5) and enforcing human confirmation.',
    inputSchema: harnessCreateDraftSchema,
    readOnly: false,
    async execute(input, ctx): Promise<{
      ok: true
      intent: OutboundIntentRecord
      memoryTrustTags: TrustTag[]
      requiresApproval: boolean
      sendMode: string
    }> {
      const gate = ctx.outboundGate ?? opts.outboundGate
      if (!gate) {
        throw new OutboundError(400, 'invalid_state', 'OutboundGate is not configured on harness context')
      }
      const run = engine.store.getRun(ctx.runId)
      if (!run || run.outboxFrozen || run.state === 'stopped') {
        throw new OutboundError(423, 'stopped', `Outbox is frozen for run '${ctx.runId}'`)
      }
      const session = ctx.sessionId ? engine.store.getSession(ctx.sessionId) : null
      const sensFn = ctx.streamSensitivity ?? opts.streamSensitivity
      const streamSens: SensitivityLevel = sensFn ? sensFn(input.target) : 'unknown'
      const sessionSens: SensitivityLevel = session
        ? maxSensitivityLevel(session.maxSensitivity, sensitivityFromTaintTags(session.taintTags))
        : 'normal'
      if (sessionSens === 'normal' && streamSens === 'l4') {
        throw new OutboundError(403, 'p1_manual_only', 'L4 target blocked for normal-sensitivity harness session')
      }
      const provenanceSensitivity = maxSensitivityLevel(streamSens, sessionSens)

      const isAgent = ctx.isAgentTurn === true
      const initiatedBy = isAgent ? 'agent' : 'owner'
      const ownerHasSentToTarget = isAgent ? undefined : input.ownerHasSentToTarget
      const ownerHasPostedInTarget = isAgent ? undefined : input.ownerHasPostedInTarget

      const memoryTrustTags = collectAllTrustTags(ctx, input.memoryTrustTags)
      const scopeKey = input.contextScopeKey ?? input.target
      const store = ctx.superAgentStore ?? opts.superAgentStore
      const contextRev = store ? store.getContextRev(ctx.owner, scopeKey) : undefined
      const op = input.replyTo
        ? { kind: 'reply' as const, target: input.replyTo, text: input.text }
        : { kind: 'send' as const, text: input.text }

      const draftInput = {
        owner: ctx.owner,
        initiatedBy,
        project: input.project ?? 'default',
        sourceRef: input.sourceRef,
        target: input.target,
        targetKind: input.targetKind,
        op,
        knowledgeRevisions: [],
        audience: input.audience,
        grantVersion: 'local-v1',
        provenance: [
          {
            kind: 'conversation' as const,
            ref: input.target,
            sensitivity: provenanceSensitivity,
          },
          ...(session && sessionSens !== 'normal' && streamSens === 'normal'
            ? [{
                kind: 'entity' as const,
                ref: input.sourceRef || `session:${session.sessionId}`,
                sensitivity: sessionSens,
              }]
            : []),
        ],
        actionKind: input.actionKind ?? 'message',
        contextScopeKey: scopeKey,
        ...(contextRev !== undefined ? { contextRev } : {}),
        contactRef: input.contactRef ?? input.target,
        category: input.category ?? 'general',
        requestedSendMode: isAgent
          ? (input.requestedSendMode === 'strict' ? 'strict' as const : 'default' as const)
          : input.requestedSendMode,
        ...(memoryTrustTags.length > 0 ? { memoryTrustTags } : {}),
        isChildSession: session ? Boolean(session.parentSessionId) : true,
        ...(ownerHasSentToTarget !== undefined ? { ownerHasSentToTarget } : {}),
        ...(ownerHasPostedInTarget !== undefined ? { ownerHasPostedInTarget } : {}),
      }

      const intent = isAgent
        ? (await gate.executeAutoSend(draftInput)).intent
        : gate.createDraft(draftInput)

      return {
        ok: true,
        intent,
        memoryTrustTags,
        requiresApproval: intent.sendMode !== 'auto-silent',
        sendMode: intent.sendMode ?? 'default',
      }
    },
  }

  const tools: readonly HarnessTool[] = [
    defineAgent as HarnessTool,
    spawnTool as HarnessTool,
    postBoard as HarnessTool,
    readBoard as HarnessTool,
    messageAgent as HarnessTool,
    waitTool as HarnessTool,
    taskCreate as HarnessTool,
    taskClaim as HarnessTool,
    taskUpdate as HarnessTool,
    steerTool as HarnessTool,
    interruptTool as HarnessTool,
    switchModelTool as HarnessTool,
    killTool as HarnessTool,
    runWorkflowTool as HarnessTool,
    queryKbTool as HarnessTool,
    createDraftTool as HarnessTool,
  ]

  const byName = new Map<string, HarnessTool>()
  for (const tool of tools) {
    byName.set(tool.name, tool)
    if (opts.registerOnEngine !== false) {
      registerAsEngineTool(engine, tool, defaultOwner)
    }
  }

  return {
    tools,
    byName,
    async invoke(name, rawArgs, ctx) {
      const tool = byName.get(name)
      if (!tool) {
        throw new Error(`Unknown harness orchestration tool: ${name}`)
      }
      const parsed = tool.inputSchema.parse(rawArgs ?? {})
      return tool.execute(parsed, ctx)
    },
    toLoopTools(ctx) {
      const agentTurnCtx: HarnessToolContext = {
        ...ctx,
        source: 'agent',
        isAgentTurn: true,
      }
      return tools.map((tool): HarnessLoopTool => {
        const schemaObj = zodToJsonSchema(tool.inputSchema, {
          name: tool.name,
          $refStrategy: 'none',
        }) as { definitions?: Record<string, Record<string, unknown>> } & Record<string, unknown>
        const parameters = schemaObj.definitions?.[tool.name] ?? schemaObj
        return {
          name: tool.name,
          description: tool.description,
          parameters,
          replay: resolveToolReplayPolicy(tool),
          execute: async (params) => {
            const parsed = tool.inputSchema.parse(params ?? {})
            return tool.execute(parsed, agentTurnCtx)
          },
        }
      })
    },
  }
}
