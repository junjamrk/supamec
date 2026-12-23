import { immutableSet } from '../sdk/collections.ts'
import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { Capabilities } from '../capabilities.ts'
import type { ChiefToolContext, McpShapeTool } from '../chief/tools.ts'
import type { Clock } from '../clock.ts'
import type { Ref } from '../domain.ts'
import type { ToolReplayPolicy } from '../harness/schema.ts'
import type { HookBus } from '../hooks/bus.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { PersonalLedger } from '../personal/ledger.ts'
import type { PolicyGatePort } from '../ports.ts'
import { RuntimeSandboxError, type RuntimeSandboxErrorCode } from '../runtime/sandbox-error.ts'
import type { Store } from '../storage/store.ts'

export type SensitivityLevel = 'normal' | 'l4' | 'unknown'
export type MemoryOrigin = 'owner_local' | 'im_inferred' | 'agent_inferred' | 'system_observation'

export type ToolSourceTag =
  | 'core'
  | `pack:${string}`
  | `plugin:${string}`
  | `mcp:${string}`
  | `skill:${string}`
  | 'harness'

export type ToolCategory = 'read' | 'local_write' | 'external_write' | 'orchestration'
export type ToolDefaultPolicy = 'always_allow' | 'require_approval' | 'deny'
export type ToolSandboxRequirement = 'in_process_safe' | 'seatbelt_ro' | 'seatbelt_rw' | 'microvm'

export interface GroundingReceipt {
  kind: 'event' | 'entity' | 'knowledge' | 'decision' | 'local_tool'
  ref: string
  summary?: string
}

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
  readonly getTurnTaint?: ChiefToolContext['getTurnTaint']
  readonly onTaintObserved?: (sensitivity: SensitivityLevel, tags?: readonly string[]) => void
  readonly citedEventRefs?: ChiefToolContext['citedEventRefs']
  readonly onCitation?: (ref: string) => void
  readonly onDraftCreated?: (idempotencyKey: string) => void
  readonly previousResult?: unknown
  /** Aborts when the caller stops waiting for this tool call. */
  readonly signal?: AbortSignal
  readonly connector?: string
  readonly category?: string
  readonly site?: string
  readonly scopeChain?: readonly string[]
  readonly cwd?: string; readonly targetUrl?: string
  readonly sandboxed?: boolean; readonly sandboxRequirement?: ToolSandboxRequirement
  readonly sandboxEnforcement?: 'strict' | 'legacy_warn'; readonly egressSessionToken?: string
  readonly egressBroker?: { mintSessionToken?(opts: { sessionId?: string; toolName: string; allowedDomains?: readonly string[]; ttlMs?: number }): string } | null
}

export interface RegisteredTool<I = unknown, O = unknown> {
  readonly name: string; readonly description: string
  readonly inputSchema: z.ZodType<I, z.ZodTypeDef, unknown>; readonly readOnly: boolean
  readonly replay?: ToolReplayPolicy; readonly toolKind?: string; readonly category?: string
  readonly connector?: string; readonly source?: 'core' | 'harness' | 'pack' | 'skill' | 'mcp' | (string & {})
  readonly defaultPolicy?: ToolDefaultPolicy; readonly sandboxRequirement?: ToolSandboxRequirement
  readonly selfSandboxed?: boolean; readonly requiresNetwork?: boolean; readonly allowedDomains?: readonly string[]
  readonly sensitivityCeiling?: SensitivityLevel
  groundingExtractor?(args: I, result: O): readonly GroundingReceipt[]
  execute(input: I, ctx: ToolExecutionContext): Promise<O> | O
}

export interface CanonicalToolDescriptor<I = unknown, O = unknown> extends RegisteredTool<I, O> {
  readonly source: ToolSourceTag; readonly category: ToolCategory; readonly defaultPolicy: ToolDefaultPolicy
  readonly sandboxRequirement: ToolSandboxRequirement; readonly selfSandboxed?: boolean
  readonly requiresNetwork?: boolean; readonly allowedDomains?: readonly string[]
  groundingExtractor?(args: I, result: O): readonly GroundingReceipt[]
  readonly replay: 'safe' | 'unsafe'; readonly sensitivityCeiling?: SensitivityLevel
}

export interface SessionToolProjectionInput {
  readonly tools?: readonly string[]
  readonly toolsDeny?: readonly string[]
  readonly parentAllowedTools?: readonly string[]
  readonly sessionKind?: 'chief' | 'coordinator' | 'worker' | 'helper'
  readonly role?: string
  readonly maxSensitivity?: SensitivityLevel
  readonly sources?: readonly string[]
  readonly categories?: readonly ToolCategory[]
  readonly readOnlyOnly?: boolean
}

export interface ToolPolicyDefaultEntry {
  readonly tool: string
  readonly source: ToolSourceTag
  readonly category: ToolCategory
  readonly defaultPolicy: ToolDefaultPolicy
  readonly sandboxRequirement: ToolSandboxRequirement
}

const SENSITIVITY_RANK: Readonly<Record<SensitivityLevel, number>> = {
  normal: 0,
  unknown: 1,
  l4: 2,
}

const SANDBOX_REQUIREMENT_RANK: Readonly<Record<ToolSandboxRequirement, number>> = {
  in_process_safe: 0,
  seatbelt_ro: 1,
  seatbelt_rw: 2,
  microvm: 3,
}

export const HELPER_STRIPPED_TOOLS = immutableSet<string>([
  'invoke_subagent', 'send_message', 'list_agent_specs', 'run_workflow',
  'define_agent',
  'spawn',
  'harness_spawn',
  'handoff_to_agent',
  // Its resume and steer actions start an existing assistant, which is dispatching by another name.
  'harness_control',
])

const DESTRUCTIVE_ORCHESTRATION_RE = /\b(kill|delete|abort|stop_run|destroy)\b/i

export function canonicalSourcePrefix(raw: RegisteredTool['source']): string {
  const tag = normalizeSourceTag(raw)
  if (tag === 'core' || tag === 'harness') return tag
  const colonIdx = tag.indexOf(':')
  const body = colonIdx >= 0 ? tag.slice(colonIdx + 1) : tag
  return body.trim().replace(/[^a-zA-Z0-9_-]+/g, '_') || 'ext'
}

export interface ToolConflictResolution {
  originalName: string
  assignedName: string
  source: ToolSourceTag
  collidedWithSource: ToolSourceTag
}

export function normalizeSourceTag(raw: RegisteredTool['source']): ToolSourceTag {
  if (!raw) return 'core'
  if (raw === 'core') return 'core'
  if (raw === 'harness') return 'harness'
  if (raw === 'pack') return 'pack:default'
  if (raw === 'skill') return 'skill:default'
  if (raw === 'mcp') return 'mcp:default'
  if (raw === 'plugin') return 'plugin:default'
  if (
    raw.startsWith('pack:')
    || raw.startsWith('plugin:')
    || raw.startsWith('mcp:')
    || raw.startsWith('skill:')
  ) {
    return raw as ToolSourceTag
  }
  return `pack:${raw}`
}

function normalizeToolCategory(tool: Pick<RegisteredTool<unknown, unknown>, 'name' | 'category' | 'readOnly' | 'source' | 'toolKind' | 'connector'>): ToolCategory {
  if (tool.category === 'read' || tool.category === 'local_write' || tool.category === 'external_write' || tool.category === 'orchestration') return tool.category
  if (tool.readOnly) return 'read'
  if (tool.source === 'harness' || tool.toolKind === 'harness') return 'orchestration'
  if (tool.connector || tool.name === 'create_draft') return 'external_write'
  return 'local_write'
}

export function deriveDefaultToolPolicy(category: ToolCategory, tool: Pick<RegisteredTool, 'name' | 'toolKind' | 'defaultPolicy'>): ToolDefaultPolicy {
  if (tool.defaultPolicy === 'always_allow' || tool.defaultPolicy === 'require_approval' || tool.defaultPolicy === 'deny') return tool.defaultPolicy
  if (category === 'read') return 'always_allow'
  if (category === 'orchestration') return (DESTRUCTIVE_ORCHESTRATION_RE.test(tool.name) || tool.toolKind === 'destructive') ? 'require_approval' : 'always_allow'
  return 'require_approval'
}

function normalizeSandboxRequirement(category: ToolCategory, tool: Pick<RegisteredTool, 'readOnly' | 'toolKind' | 'sandboxRequirement'>): ToolSandboxRequirement {
  if (tool.sandboxRequirement === 'in_process_safe' || tool.sandboxRequirement === 'seatbelt_ro' || tool.sandboxRequirement === 'seatbelt_rw' || tool.sandboxRequirement === 'microvm') return tool.sandboxRequirement
  if (tool.toolKind === 'exec') return tool.readOnly ? 'seatbelt_ro' : 'seatbelt_rw'
  if (category === 'local_write') return 'seatbelt_rw'
  return 'in_process_safe'
}

export function normalizeCanonicalToolDescriptor<I = unknown, O = unknown>(tool: RegisteredTool<I, O> | CanonicalToolDescriptor<I, O>): CanonicalToolDescriptor<I, O> {
  const source = normalizeSourceTag(tool.source)
  const category = normalizeToolCategory(tool)
  const defaultPolicy = deriveDefaultToolPolicy(category, tool)
  const sandboxRequirement = normalizeSandboxRequirement(category, tool)
  const replay: 'safe' | 'unsafe' = tool.replay ?? (tool.readOnly ? 'safe' : 'unsafe')
  return { ...tool, source, category, defaultPolicy, sandboxRequirement, replay }
}

function matchesToolPattern(name: string, pattern: string): boolean {
  if (pattern === '*' || pattern === name) return true
  return pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : false
}

function matchesSourceFilter(actualSource: ToolSourceTag, filterSource: string): boolean {
  if (actualSource === filterSource) return true
  if (filterSource.endsWith('*')) return actualSource.startsWith(filterSource.slice(0, -1))
  if (filterSource === 'pack' || filterSource === 'plugin' || filterSource === 'mcp' || filterSource === 'skill') return actualSource.startsWith(`${filterSource}:`)
  return false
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
  protected readonly tools = new Map<string, RegisteredTool>()
  protected readonly registeredOriginals = new Set<string>()
  protected readonly conflicts: ToolConflictResolution[] = []

  protected resolveConflictName(baseName: string, incomingSource: ToolSourceTag): string {
    const prefix = canonicalSourcePrefix(incomingSource)
    const first = `${prefix}.${baseName}`
    if (!this.tools.has(first)) return first
    const typedPrefix = incomingSource.replace(':', '_').replace(/[^a-zA-Z0-9_-]+/g, '_')
    const second = `${typedPrefix}.${baseName}`
    if (!this.tools.has(second)) return second
    let idx = 2
    while (this.tools.has(`${typedPrefix}_${idx}.${baseName}`)) idx += 1
    return `${typedPrefix}_${idx}.${baseName}`
  }

  register<I, O>(tool: RegisteredTool<I, O>, opts: { replace?: boolean; sourceTag?: ToolSourceTag | string } = {}): RegisteredTool<I, O> {
    if (!tool.name.trim()) throw new Error('Tool name must be non-empty')
    const incomingSource = normalizeSourceTag((opts.sourceTag ?? tool.source) as RegisteredTool['source'])
    const originKey = `${incomingSource}\0${tool.name}`
    if (!opts.replace && this.registeredOriginals.has(originKey)) {
      throw new Error(`Duplicate registered tool: ${tool.name} (source=${incomingSource})`)
    }
    const tagged = opts.sourceTag ? { ...tool, source: incomingSource } : tool
    const existing = this.tools.get(tagged.name)
    if (!existing || opts.replace) {
      this.registeredOriginals.add(originKey)
      this.tools.set(tagged.name, tagged as RegisteredTool)
      return tagged
    }
    const existingSource = normalizeSourceTag(existing.source)
    if (existingSource === incomingSource) {
      throw new Error(`Duplicate registered tool: ${tagged.name} (source=${incomingSource})`)
    }
    if (incomingSource === 'core' && existingSource !== 'core') {
      const displacedName = this.resolveConflictName(existing.name, existingSource)
      const displaced = { ...existing, name: displacedName }
      this.tools.delete(existing.name)
      this.tools.set(displacedName, displaced)
      this.conflicts.push({ originalName: existing.name, assignedName: displacedName, source: existingSource, collidedWithSource: 'core' })
      this.registeredOriginals.add(originKey)
      this.tools.set(tagged.name, tagged as RegisteredTool)
      return tagged
    }
    const namespaced = this.resolveConflictName(tagged.name, incomingSource)
    const renamed = { ...tagged, name: namespaced }
    this.conflicts.push({ originalName: tagged.name, assignedName: namespaced, source: incomingSource, collidedWithSource: existingSource })
    this.registeredOriginals.add(originKey)
    this.tools.set(namespaced, renamed as RegisteredTool)
    return renamed
  }

  getConflictResolutions(): ToolConflictResolution[] {
    return [...this.conflicts]
  }

  registerMany(tools: readonly RegisteredTool[], opts: { replace?: boolean; sourceTag?: ToolSourceTag | string } = {}): void {
    for (const tool of tools) {
      this.register(tool, opts)
    }
  }

  unregister(name: string): boolean {
    const existing = this.tools.get(name)
    if (existing) {
      const src = normalizeSourceTag(existing.source)
      this.registeredOriginals.delete(`${src}\0${existing.name}`)
      const c = this.conflicts.find(x => x.assignedName === name && x.source === src)
      if (c) this.registeredOriginals.delete(`${src}\0${c.originalName}`)
    }
    return this.tools.delete(name)
  }

  unregisterBySource(sourceFilter: string): number {
    let removed = 0
    for (const tool of [...this.tools.values()]) {
      if (matchesSourceFilter(normalizeSourceTag(tool.source), sourceFilter)) {
        if (this.unregister(tool.name)) removed += 1
      }
    }
    return removed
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

    const requiredSandbox: ToolSandboxRequirement = tool.sandboxRequirement ?? 'in_process_safe'
    if (requiredSandbox !== 'in_process_safe' && !tool.selfSandboxed) {
      const callerSandbox: ToolSandboxRequirement = ctx.sandboxRequirement ?? 'in_process_safe'
      const satisfied = ctx.sandboxed === true && SANDBOX_REQUIREMENT_RANK[callerSandbox] >= SANDBOX_REQUIREMENT_RANK[requiredSandbox]
      if (!satisfied && ctx.sandboxEnforcement !== 'legacy_warn') {
        const tier = requiredSandbox === 'microvm' ? 'microvm' : requiredSandbox === 'seatbelt_rw' ? 'seatbelt_rw' : 'seatbelt_ro'
        throw new RuntimeSandboxError('sandbox_required' as RuntimeSandboxErrorCode, {
          runtimeId: 'tool-registry', tier,
          detail: `Tool '${name}' requires sandbox '${requiredSandbox}' (caller sandboxed=${String(ctx.sandboxed === true)}, posture=${callerSandbox})`,
        })
      }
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

    let execCtx: ToolExecutionContext = ctx
    if ((tool.requiresNetwork || (tool.allowedDomains && tool.allowedDomains.length > 0)) && !ctx.egressSessionToken && typeof ctx.egressBroker?.mintSessionToken === 'function') {
      const mintedToken = ctx.egressBroker.mintSessionToken({
        sessionId: ctx.sessionId, toolName: tool.name,
        ...(tool.allowedDomains ? { allowedDomains: tool.allowedDomains } : {}), ttlMs: 120_000,
      })
      execCtx = { ...ctx, egressSessionToken: mintedToken }
    }

    const parsed = tool.inputSchema.parse(effectiveArgs)
    const started = Date.now()
    let result: unknown
    let errMsg: string | undefined
    try {
      result = await tool.execute(parsed, execCtx)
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

export class UnifiedToolPlane extends ToolRegistry {
  protected readonly descriptors = new Map<string, CanonicalToolDescriptor>()

  override register<I, O>(
    tool: RegisteredTool<I, O> | CanonicalToolDescriptor<I, O>,
    opts: { replace?: boolean; sourceTag?: ToolSourceTag | string } = {},
  ): CanonicalToolDescriptor<I, O> {
    const incoming = opts.sourceTag ? { ...tool, source: opts.sourceTag as ToolSourceTag } : tool
    const prevAtBase = this.tools.get(incoming.name)
    const prevBaseDesc = this.descriptors.get(incoming.name)
    const registered = super.register(incoming, opts)
    const normalized = normalizeCanonicalToolDescriptor(registered)
    this.tools.set(normalized.name, normalized as RegisteredTool)
    // If core displaced a previous non-core tool to a namespaced name, update its descriptor entry too.
    if (prevAtBase && prevBaseDesc && this.tools.get(prevAtBase.name)?.source !== prevBaseDesc.source) {
      for (const c of this.conflicts) {
        if (c.originalName === prevBaseDesc.name && c.source === normalizeSourceTag(prevBaseDesc.source)) {
          const displacedTool = this.tools.get(c.assignedName)
          if (displacedTool) {
            const displacedDesc = normalizeCanonicalToolDescriptor({ ...prevBaseDesc, name: c.assignedName })
            this.descriptors.set(c.assignedName, displacedDesc)
            this.tools.set(c.assignedName, displacedDesc as RegisteredTool)
          }
        }
      }
    }
    this.descriptors.set(normalized.name, normalized as CanonicalToolDescriptor)
    return normalized
  }

  override registerMany(
    tools: readonly (RegisteredTool | CanonicalToolDescriptor)[],
    opts: { replace?: boolean; sourceTag?: ToolSourceTag | string } = {},
  ): void {
    for (const tool of tools) {
      this.register(tool, opts)
    }
  }

  override unregister(name: string): boolean {
    const removedDesc = this.descriptors.delete(name)
    const removedBase = super.unregister(name)
    return removedDesc || removedBase
  }

  unregisterBySource(source: ToolSourceTag | string): number {
    let removed = 0
    for (const [name, desc] of [...this.descriptors.entries()]) {
      if (matchesSourceFilter(desc.source, source)) {
        if (this.unregister(name)) {
          removed += 1
        }
      }
    }
    return removed
  }

  getDescriptor(name: string): CanonicalToolDescriptor | undefined {
    return this.descriptors.get(name)
  }

  listDescriptors(filter?: {
    readOnly?: boolean
    source?: string
    category?: ToolCategory
    allowedTools?: readonly string[]
    denyTools?: readonly string[]
  }): CanonicalToolDescriptor[] {
    let items = [...this.descriptors.values()]
    if (filter?.readOnly !== undefined) {
      items = items.filter(d => d.readOnly === filter.readOnly)
    }
    if (filter?.source !== undefined) {
      items = items.filter(d => matchesSourceFilter(d.source, filter.source!))
    }
    if (filter?.category !== undefined) {
      items = items.filter(d => d.category === filter.category)
    }
    if (filter?.allowedTools !== undefined || filter?.denyTools !== undefined) {
      items = items.filter(d => isToolPermittedByLists(d.name, filter.allowedTools, filter.denyTools))
    }
    return items.sort((a, b) => a.name.localeCompare(b.name))
  }

  selectForSession(spec: SessionToolProjectionInput = {}): CanonicalToolDescriptor[] {
    let items = [...this.descriptors.values()]

    if (spec.sources && spec.sources.length > 0) {
      items = items.filter(d => spec.sources!.some(src => matchesSourceFilter(d.source, src)))
    }
    if (spec.categories && spec.categories.length > 0) {
      items = items.filter(d => spec.categories!.includes(d.category))
    }
    if (spec.readOnlyOnly) {
      items = items.filter(d => d.readOnly)
    }
    if (spec.maxSensitivity !== undefined) {
      const ceilingRank = SENSITIVITY_RANK[spec.maxSensitivity]
      items = items.filter(d => SENSITIVITY_RANK[d.sensitivityCeiling ?? 'normal'] <= ceilingRank)
    }

    // Rule: tools includes '*' or tools.length === 0 => inherit full candidate set
    if (spec.tools && spec.tools.length > 0 && !spec.tools.includes('*')) {
      items = items.filter(d => spec.tools!.some(pat => matchesToolPattern(d.name, pat)))
    }

    // Intersect with parentAllowedTools when provided
    if (spec.parentAllowedTools !== undefined && !spec.parentAllowedTools.includes('*')) {
      items = items.filter(d => spec.parentAllowedTools!.some(pat => matchesToolPattern(d.name, pat)))
    }

    // Subtract toolsDeny (supporting '*' to deny all)
    if (spec.toolsDeny && spec.toolsDeny.length > 0) {
      if (spec.toolsDeny.includes('*')) {
        return []
      }
      items = items.filter(d => !spec.toolsDeny!.some(pat => matchesToolPattern(d.name, pat)))
    }

    // Helper sessions strip agent-spawning / delegation tools
    if (spec.sessionKind === 'helper' || spec.role === 'helper') {
      items = items.filter(d => !HELPER_STRIPPED_TOOLS.has(d.name))
    }

    return items.sort((a, b) => a.name.localeCompare(b.name))
  }

  policyDefaults(): ToolPolicyDefaultEntry[] {
    return [...this.descriptors.values()]
      .map(d => ({ tool: d.name, source: d.source, category: d.category, defaultPolicy: d.defaultPolicy, sandboxRequirement: d.sandboxRequirement }))
      .sort((a, b) => a.tool.localeCompare(b.tool))
  }

  seedPolicyGate(
    policyGate: {
      listToolRules(owner: string, scopeLevel?: 'tool'): Array<{ targetPattern: string; effect: string }>
      upsertToolRule(input: { owner: string; scopeLevel: 'tool'; targetPattern: string; effect: ToolDefaultPolicy; nowMs?: number }): unknown
    },
    owner: string,
    opts: { replaceExisting?: boolean; nowMs?: number } = {},
  ): number {
    const existing = new Map(policyGate.listToolRules(owner, 'tool').map(r => [r.targetPattern, r.effect]))
    let seeded = 0
    for (const entry of this.policyDefaults()) {
      const prev = existing.get(entry.tool)
      if (prev === 'deny' || (prev !== undefined && !opts.replaceExisting)) continue
      policyGate.upsertToolRule({ owner, scopeLevel: 'tool', targetPattern: entry.tool, effect: entry.defaultPolicy, ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}) })
      seeded += 1
    }
    return seeded
  }

  extractGroundingReceipts(name: string, args: unknown, result: unknown): GroundingReceipt[] {
    const desc = this.descriptors.get(name)
    if (!desc?.groundingExtractor) return []
    try { return [...desc.groundingExtractor(args, result)] } catch { return [] }
  }

  toMcpTools(filter: SessionToolProjectionInput & { allowedTools?: readonly string[] } = {}): McpShapeTool[] {
    const plane = this
    const effectiveTools = filter.tools ?? filter.allowedTools
    const selected = this.selectForSession({ ...filter, ...(effectiveTools !== undefined ? { tools: effectiveTools } : {}) })
    return selected.map((desc): McpShapeTool => ({
      name: desc.name, description: desc.description, inputSchema: desc.inputSchema, readOnly: desc.readOnly, replay: desc.replay,
      execute(input, chiefCtx: ChiefToolContext) {
        const execCtx: ToolExecutionContext = {
          ...(chiefCtx as unknown as Record<string, unknown>),
          runId: chiefCtx.runId ?? 'mcp', owner: chiefCtx.owner, sessionId: chiefCtx.sessionId, origin: chiefCtx.origin,
          maxSensitivity: chiefCtx.maxSensitivity, taintTags: chiefCtx.getTurnTaint?.().taintTags, policyGate: chiefCtx.policyGate,
          signal: chiefCtx.signal,
          hookBus: chiefCtx.hookBus, memoryRouter: chiefCtx.memoryRouter, dualBrain: chiefCtx.dualBrain, outboundGate: chiefCtx.outboundGate,
          skillLoader: chiefCtx.skillLoader, store: chiefCtx.store, clock: chiefCtx.clock, caps: chiefCtx.caps, ledger: chiefCtx.ledger,
          streamSensitivity: chiefCtx.streamSensitivity, entitySensitivity: chiefCtx.entitySensitivity, excludedStreams: chiefCtx.excludedStreams,
          onMemoryCitation: chiefCtx.onMemoryCitation as ToolExecutionContext['onMemoryCitation'],
          onTaintObserved: chiefCtx.onTaintObserved, onCitation: chiefCtx.onCitation, onDraftCreated: chiefCtx.onDraftCreated,
        }
        return plane.invoke(desc.name, input, execCtx)
      },
    }))
  }
}
