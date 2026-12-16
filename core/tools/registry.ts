import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { Capabilities } from '../capabilities.ts'
import type { Clock } from '../clock.ts'
import type { Ref } from '../domain.ts'
import type { ToolReplayPolicy } from '../harness/schema.ts'
import type { HookBus } from '../hooks/bus.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { PersonalLedger } from '../personal-ledger.ts'
import type { PolicyGatePort } from '../ports.ts'
import type { Store } from '../storage/store.ts'

export type SensitivityLevel = 'normal' | 'l4' | 'unknown'
export type MemoryOrigin = 'owner_local' | 'im_inferred' | 'agent_inferred' | 'system_observation'

export interface SkillEntryLike {
  readonly name: string
  readonly description?: string
  readonly layer?: string
  readonly path?: string
  readonly content?: string
  readonly allowedTools?: readonly string[]
}

export interface SkillLoaderPort {
  listSkills?(): readonly SkillEntryLike[] | Promise<readonly SkillEntryLike[]>
  formatSkillIndexPrompt?(filterNames?: readonly string[]): string
  readSkill?(name: string): Promise<SkillEntryLike | string | null> | SkillEntryLike | string | null
  getSkill?(name: string): Promise<SkillEntryLike | string | null> | SkillEntryLike | string | null
}

export interface MemoryRouterHitLike {
  readonly brain?: 'work' | 'private'
  readonly slug?: string
  readonly title?: string
  readonly section?: string
  readonly sectionTitle?: string
  readonly sectionContent?: string
  readonly excerpt?: string
  readonly content?: string
  readonly score?: number
  readonly lexicalScore?: number
  readonly trustTag?: string
  readonly sensitivity?: SensitivityLevel
  readonly sourceRef?: string
  readonly bodyHash?: string
  readonly pageSha?: string
  readonly commitSha?: string
  readonly claimId?: string
  readonly revision?: string | number
  readonly wikilinks?: readonly string[]
}

export interface MemoryRouterClaimLike {
  readonly claimId: string
  readonly brain?: 'work' | 'private'
  readonly subjectId?: string
  readonly predicate?: string
  readonly value?: unknown
  readonly trustTag?: string
  readonly sensitivity?: SensitivityLevel
  readonly sourceRef?: string
  readonly tRecordedAt?: string
}

export type MemoryRouterClaimEntry =
  | MemoryRouterClaimLike
  | { readonly claim: MemoryRouterClaimLike; readonly score?: number }

export interface MemoryRouterRetrieveLike {
  readonly brainsQueried?: readonly ('work' | 'private')[]
  readonly hits?: readonly MemoryRouterHitLike[]
  readonly sections?: readonly MemoryRouterHitLike[]
  readonly claims?: readonly MemoryRouterClaimEntry[]
  readonly promptText?: string
  readonly contextText?: string
}

export interface MemoryRouterPort {
  retrieve?(input: {
    query: string
    owner: string
    caller?: 'owner' | 'external'
    maxSensitivity?: SensitivityLevel
    brains?: readonly ('work' | 'private')[]
    limit?: number
  }): Promise<MemoryRouterRetrieveLike>
  search?(input: {
    query: string
    owner?: string
    caller?: 'owner' | 'external'
    maxSensitivity?: SensitivityLevel
    brains?: readonly ('work' | 'private')[]
    limit?: number
  }): Promise<{
    brainsQueried?: readonly ('work' | 'private')[]
    hits: readonly MemoryRouterHitLike[]
  }>
  assemblePromptContext?(input: {
    query: string
    owner: string
    caller?: 'owner' | 'external'
    maxSensitivity?: SensitivityLevel
    limit?: number
    maxTokens?: number
  }): Promise<{
    text?: string
    prompt?: string
    promptText?: string
    citations?: readonly MemoryRouterHitLike[]
    claims?: readonly MemoryRouterClaimEntry[]
    retrieval?: MemoryRouterRetrieveLike
  }>
}

export interface ToolExecutionContext {
  readonly runId: string
  readonly owner: string
  readonly sessionId?: string
  readonly origin?: MemoryOrigin
  readonly source?: string
  readonly isAgentTurn?: boolean
  readonly maxSensitivity?: SensitivityLevel
  readonly taintTags?: readonly string[]
  readonly allowedTools?: readonly string[]
  readonly toolsDeny?: readonly string[]
  readonly policyGate?: PolicyGatePort
  readonly hookBus?: HookBus
  readonly memoryRouter?: MemoryRouterPort
  readonly dualBrain?: DualBrainKB
  readonly outboundGate?: OutboundGate
  readonly skillLoader?: SkillLoaderPort
  readonly store?: Store
  readonly clock?: Clock
  readonly caps?: Capabilities
  readonly ledger?: PersonalLedger
  readonly streamSensitivity?: (stream: Ref) => SensitivityLevel
  readonly entitySensitivity?: (entityKey: string) => SensitivityLevel
  readonly excludedStreams?: () => readonly Ref[]
  readonly onMemoryCitation?: (citation: {
    brain?: string
    slug?: string
    trustTag?: string
    claimId?: string
    sourceRef?: string
    pageSha?: string
    commitSha?: string
  }) => void
  readonly onTaintObserved?: (sensitivity: SensitivityLevel, tags?: readonly string[]) => void
  readonly onCitation?: (ref: string) => void
  readonly onDraftCreated?: (idempotencyKey: string) => void
  readonly previousResult?: unknown
  readonly connector?: string
  readonly category?: string
  readonly site?: string
  readonly scopeChain?: readonly string[]
  readonly cwd?: string
  readonly targetUrl?: string
}

export interface RegisteredTool<I = unknown, O = unknown> {
  readonly name: string
  readonly description: string
  readonly inputSchema: z.ZodType<I, z.ZodTypeDef, unknown>
  readonly readOnly: boolean
  readonly replay?: ToolReplayPolicy
  readonly toolKind?: string
  readonly category?: string
  readonly connector?: string
  readonly source?: 'core' | 'harness' | 'pack' | 'skill' | 'mcp' | (string & {})
  execute(input: I, ctx: ToolExecutionContext): Promise<O> | O
}

export class ToolPolicyBlockedError extends Error {
  readonly code: 'tool_not_allowed' | 'policy_denied' | 'policy_approval_required' | 'hook_blocked'
  readonly toolName: string

  constructor(
    code: 'tool_not_allowed' | 'policy_denied' | 'policy_approval_required' | 'hook_blocked',
    toolName: string,
    message: string,
  ) {
    super(message)
    this.name = 'ToolPolicyBlockedError'
    this.code = code
    this.toolName = toolName
  }
}

function isToolPermittedByLists(
  name: string,
  allowedTools?: readonly string[],
  denyTools?: readonly string[],
): boolean {
  if (denyTools && denyTools.includes(name)) return false
  if (allowedTools && !allowedTools.includes('*') && !allowedTools.includes(name)) return false
  return true
}

function toJsonSchemaParams(schema: z.ZodType<unknown, z.ZodTypeDef, unknown>): Record<string, unknown> {
  const raw = zodToJsonSchema(schema, { $refStrategy: 'none' }) as Record<string, unknown>
  const { $schema: _ignored, ...rest } = raw
  return {
    type: 'object',
    ...rest,
  }
}

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>()

  register<I, O>(tool: RegisteredTool<I, O>, opts: { replace?: boolean } = {}): RegisteredTool<I, O> {
    if (!tool.name.trim()) {
      throw new Error('Tool name must be non-empty')
    }
    if (!opts.replace && this.tools.has(tool.name)) {
      throw new Error(`Duplicate registered tool: ${tool.name}`)
    }
    this.tools.set(tool.name, tool as RegisteredTool)
    return tool
  }

  registerMany(tools: readonly RegisteredTool[], opts: { replace?: boolean } = {}): void {
    for (const tool of tools) {
      this.register(tool, opts)
    }
  }

  unregister(name: string): boolean {
    return this.tools.delete(name)
  }

  get(name: string): RegisteredTool | undefined {
    return this.tools.get(name)
  }

  has(name: string): boolean {
    return this.tools.has(name)
  }

  list(filter?: {
    readOnly?: boolean
    source?: string
    allowedTools?: readonly string[]
    denyTools?: readonly string[]
  }): RegisteredTool[] {
    let items = [...this.tools.values()]
    if (filter?.readOnly !== undefined) {
      items = items.filter(t => t.readOnly === filter.readOnly)
    }
    if (filter?.source !== undefined) {
      items = items.filter(t => t.source === filter.source)
    }
    if (filter?.allowedTools !== undefined || filter?.denyTools !== undefined) {
      items = items.filter(t => isToolPermittedByLists(t.name, filter.allowedTools, filter.denyTools))
    }
    return items.sort((a, b) => a.name.localeCompare(b.name))
  }

  toModelToolDefinitions(filter?: {
    allowedTools?: readonly string[]
    denyTools?: readonly string[]
  }): Array<{ name: string; description: string; parameters: Record<string, unknown> }> {
    return this.list(filter).map(tool => ({
      name: tool.name,
      description: tool.description,
      parameters: toJsonSchemaParams(tool.inputSchema),
    }))
  }

  async invoke(name: string, rawArgs: unknown, ctx: ToolExecutionContext): Promise<unknown> {
    const tool = this.tools.get(name)
    if (!tool) {
      throw new Error(`Unknown tool: ${name}`)
    }

    if (!isToolPermittedByLists(name, ctx.allowedTools, ctx.toolsDeny)) {
      throw new ToolPolicyBlockedError('tool_not_allowed', name, `Tool '${name}' is not permitted for this session`)
    }

    let effectiveArgs: Record<string, unknown> =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? { ...(rawArgs as Record<string, unknown>) }
        : {}

    if (ctx.policyGate) {
      const targetUrl =
        ctx.targetUrl
        ?? (typeof effectiveArgs.url === 'string'
          ? effectiveArgs.url
          : typeof effectiveArgs.targetUrl === 'string'
            ? effectiveArgs.targetUrl
            : undefined)
      const cwd =
        ctx.cwd
        ?? (typeof effectiveArgs.cwd === 'string'
          ? effectiveArgs.cwd
          : typeof effectiveArgs.workspaceRoot === 'string'
            ? effectiveArgs.workspaceRoot
            : undefined)
      const verdict = ctx.policyGate.evaluateToolCall({
        owner: ctx.owner,
        tool: name,
        args: effectiveArgs,
        toolKind: tool.toolKind ?? (tool.readOnly ? 'read' : 'write'),
        cwd,
        targetUrl,
        connector: ctx.connector ?? tool.connector,
        category: ctx.category ?? tool.category,
        site: ctx.site,
        scopeChain: ctx.scopeChain,
        taintTags: ctx.taintTags,
      })
      if (verdict.decision !== 'always_allow') {
        const code = verdict.decision === 'require_approval' ? 'policy_approval_required' : 'policy_denied'
        throw new ToolPolicyBlockedError(code, name, verdict.reason)
      }
    }

    if (ctx.hookBus) {
      const hookRes = await ctx.hookBus.emitBeforeToolCall({
        toolName: name,
        args: effectiveArgs,
        owner: ctx.owner,
        sessionId: ctx.sessionId,
        runId: ctx.runId,
        toolKind: tool.toolKind ?? (tool.readOnly ? 'read' : 'write'),
        cwd: ctx.cwd,
        targetUrl: ctx.targetUrl,
      })
      if (hookRes.blocked) {
        throw new ToolPolicyBlockedError(
          'hook_blocked',
          name,
          hookRes.reason ?? `Tool '${name}' blocked by hook '${hookRes.blockedBy ?? 'unknown'}'`,
        )
      }
      effectiveArgs = hookRes.args
    }

    const parsed = tool.inputSchema.parse(effectiveArgs)
    const started = Date.now()
    let result: unknown
    let errMsg: string | undefined
    try {
      result = await tool.execute(parsed, ctx)
      return result
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err)
      throw err
    } finally {
      if (ctx.hookBus) {
        await ctx.hookBus.emit('afterToolCall', {
          toolName: name,
          args: effectiveArgs,
          ...(errMsg === undefined ? { result } : { error: errMsg }),
          durationMs: Date.now() - started,
          owner: ctx.owner,
          sessionId: ctx.sessionId,
          runId: ctx.runId,
        }).catch(() => undefined)
      }
    }
  }
}
