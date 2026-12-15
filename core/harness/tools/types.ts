import type { z } from 'zod'
import type { SensitivityLevel } from '../../chief/tools.ts'
import type { Ref } from '../../domain.ts'
import type { DualBrainKB } from '../../knowledge/dual-brain.ts'
import type { MemoryRouter } from '../../knowledge/memory-router.ts'
import type {
  MemoryCitation,
  MemoryCitationLike,
  TrustTag,
} from '../../knowledge/trust.ts'
import type { OutboundGate } from '../../outbound/gate.ts'
import type { FunnelStore } from '../../storage/funnel.ts'
import type {
  ToolCategory,
  ToolDefaultPolicy,
  ToolSandboxRequirement,
  ToolSourceTag,
} from '../../tools/registry.ts'
import type { HarnessLoopTool, ToolReplayPolicy } from '../agent-loop.ts'
import { HarnessPolicyError, type HarnessEngine, type RegisteredEngineTool } from '../engine.ts'
import {
  isExternalCliRuntime,
  isSensitivityPermitted,
  sensitivityFromTaintTags,
  type HarnessSession,
  type SpawnSource,
} from '../schema.ts'

export interface HarnessToolContext {
  readonly runId: string
  readonly owner: string
  readonly sessionId?: string
  readonly source?: SpawnSource
  readonly isAgentTurn?: boolean
  readonly parentAllowedTools?: readonly string[]
  readonly previousResult?: unknown
  readonly dualBrain?: DualBrainKB
  readonly memoryRouter?: MemoryRouter
  readonly outboundGate?: OutboundGate
  readonly funnelStore?: FunnelStore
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
  readonly source?: ToolSourceTag
  readonly category?: ToolCategory
  readonly defaultPolicy?: ToolDefaultPolicy
  readonly sandboxRequirement?: ToolSandboxRequirement
  execute(input: I, ctx: HarnessToolContext): Promise<O> | O
}

export interface HarnessToolset {
  readonly tools: readonly HarnessTool[]
  readonly byName: ReadonlyMap<string, HarnessTool>
  invoke(name: string, rawArgs: unknown, ctx: HarnessToolContext): Promise<unknown>
  toLoopTools(ctx: HarnessToolContext): HarnessLoopTool[]
}

export const HARNESS_TOOL_DESCRIPTORS: Record<
  string,
  {
    category: ToolCategory
    defaultPolicy: ToolDefaultPolicy
    sandboxRequirement: ToolSandboxRequirement
  }
> = {
  define_agent: { category: 'orchestration', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe' },
  spawn: { category: 'orchestration', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe' },
  post_board: { category: 'orchestration', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe' },
  read_board: { category: 'read', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe' },
  message_agent: { category: 'orchestration', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe' },
  wait: { category: 'read', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe' },
  task_create: { category: 'orchestration', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe' },
  task_claim: { category: 'orchestration', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe' },
  task_update: { category: 'orchestration', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe' },
  task_verify: { category: 'orchestration', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe' },
  steer: { category: 'orchestration', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe' },
  interrupt: { category: 'orchestration', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe' },
  switch_model: { category: 'orchestration', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe' },
  kill: { category: 'orchestration', defaultPolicy: 'require_approval', sandboxRequirement: 'in_process_safe' },
  run_workflow: { category: 'orchestration', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe' },
  query_kb: { category: 'read', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe' },
  create_draft: { category: 'external_write', defaultPolicy: 'require_approval', sandboxRequirement: 'in_process_safe' },
  handoff_to_agent: { category: 'orchestration', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe' },
  harness_control: { category: 'orchestration', defaultPolicy: 'require_approval', sandboxRequirement: 'in_process_safe' },
  lcm_grep: { category: 'read', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe' },
  lcm_describe: { category: 'read', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe' },
  lcm_expand: { category: 'read', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe' },
}

export function enrichHarnessToolDescriptor(tool: HarnessTool): HarnessTool {
  const meta = HARNESS_TOOL_DESCRIPTORS[tool.name] ?? {
    category: tool.readOnly ? ('read' as const) : ('orchestration' as const),
    defaultPolicy: tool.readOnly ? ('always_allow' as const) : ('require_approval' as const),
    sandboxRequirement: 'in_process_safe' as const,
  }
  return {
    ...tool,
    source: tool.source ?? 'harness',
    category: tool.category ?? meta.category,
    defaultPolicy: tool.defaultPolicy ?? meta.defaultPolicy,
    sandboxRequirement: tool.sandboxRequirement ?? meta.sandboxRequirement,
  }
}

export function registerAsEngineTool<I, O>(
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

export function requireBoundSessionId(ctx: HarnessToolContext, toolName: string): string {
  if (!ctx.sessionId) {
    throw new Error(`${toolName} requires bound ctx.sessionId during agent turns`)
  }
  return ctx.sessionId
}

export function isSameOrDescendantSession(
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

export function assertControlAuthorization(
  engine: HarnessEngine,
  ctx: HarnessToolContext,
  targetSessionId: string,
  toolName: 'steer' | 'interrupt' | 'kill' | 'resume' | 'switch_model',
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

export function enforceSteerTaintPolicy(
  engine: HarnessEngine,
  caller: HarnessSession | null,
  target: HarnessSession,
): void {
  if (!caller) return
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
