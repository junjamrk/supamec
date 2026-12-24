import { isScopedPage, type BrainFocus } from '../knowledge/scope.ts'
import { immutableSet } from '../sdk/collections.ts'
import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { Capabilities } from '../capabilities.ts'
import type { Clock } from '../clock.ts'
import {
  degradeChiefAnswer,
  UNVERIFIED_BADGE,
  validateConversationalResponse,
  type ChiefObligationSummary,
  type EntityFreshnessEntry,
} from '../contract/validate.ts'
import type { Verdict, VerdictViolation } from '../contract/verdict.ts'
import type { Ref } from '../domain.ts'
import type { AgentSpec, ToolReplayPolicy } from '../harness/schema.ts'
import type { HarnessEngine } from '../harness/engine.ts'
import type { HarnessToolset } from '../harness/tools.ts'
import type { DreamEngine } from '../knowledge/dream.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import type { MemoryConflictGroup } from '../knowledge/memory/conflicts.ts'
import type { MemoryCitation, MemoryCitationLike, TrustTag } from '../knowledge/trust.ts'
import type { ToolDefinitionSpec } from '../ports.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { PersonalLedger } from '../personal/ledger.ts'
import type { Store } from '../storage/store.ts'
import type { MemoryOrigin } from '../storage/owner-memory.ts'
import type {
  GroundingReceipt,
  ToolCategory,
  ToolDefaultPolicy,
  ToolRegistry,
  ToolSandboxRequirement,
} from '../tools/registry.ts'
import { createClueChiefTools, createDeskChiefTools } from './tools/desk-tools.ts'
import { wrapDeskToolsWithExplicitRuleProvenance } from './tools/desk-helpers.ts'
import { createHarnessChiefTools } from './tools/harness-tools.ts'
import { createOwnerChiefTools } from './tools/owner-tools.ts'
import { createKbChiefTools } from './tools/kb-tools.ts'
import { collectToolGrounding, rehydrateChiefStateFromPersistedTools } from './tools/rehydrate.ts'
import { containsAnyAsciiWord, containsAnyPhrase } from './lexicon-match.ts'

export { collectToolGrounding, rehydrateChiefStateFromPersistedTools }

export type SensitivityLevel = 'normal' | 'l4' | 'unknown'

export interface McpShapeTool<I = unknown, O = unknown> {
  readonly name: string
  readonly description: string
  readonly inputSchema: z.ZodType<I, z.ZodTypeDef, unknown>
  readonly readOnly: boolean
  readonly replay?: ToolReplayPolicy
  execute(input: I, ctx: ChiefToolContext): Promise<O> | O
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
  readonly trustTag?: TrustTag | string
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
  readonly trustTag?: TrustTag | string
  readonly sensitivity?: SensitivityLevel
  readonly sourceRef?: string
  readonly tRecordedAt?: string
}

export type MemoryRouterClaimEntry = MemoryRouterClaimLike | { readonly claim: MemoryRouterClaimLike; readonly score?: number }

export interface MemoryRouterRetrieveLike {
  readonly brainsQueried?: readonly ('work' | 'private')[]
  readonly hits?: readonly MemoryRouterHitLike[]
  readonly sections?: readonly MemoryRouterHitLike[]
  readonly claims?: readonly MemoryRouterClaimEntry[]
  readonly conflicts?: readonly MemoryConflictGroup[]
  readonly promptText?: string
  readonly contextText?: string
}

export interface MemoryRouterPort {
  readonly directory?: Pick<import('../knowledge/memory/directory.ts').MemoryDirectory, 'ready' | 'navigate' | 'outline' | 'signposts' | 'grep' | 'readPage' | 'listPages'>
  readonly pages?: Pick<import('../knowledge/memory/page-publisher.ts').PagePublisher, 'publish'>
  writeNote?(input: import('../knowledge/assistant-notes.ts').AssistantNoteInput): import('../knowledge/scoped-documents.ts').DocumentRef
  retrieve?(input: {
    focus?: BrainFocus
    ownerQuerySession?: string
    appliesTo?: readonly string[]
    query: string
    owner: string
    caller?: 'owner' | 'external'
    maxSensitivity?: SensitivityLevel
    brains?: readonly ('work' | 'private')[]
    limit?: number
    mode?: 'fast' | 'deep'
    fastPath?: boolean
    disableQueryExpansion?: boolean
  }): Promise<MemoryRouterRetrieveLike>
  search?(input: {
    focus?: BrainFocus
    ownerQuerySession?: string
    appliesTo?: readonly string[]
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
    focus?: BrainFocus
    ownerQuerySession?: string
    query: string
    owner: string
    caller?: 'owner' | 'external'
    maxSensitivity?: SensitivityLevel
    appliesTo?: readonly string[]
    workspaceRoot?: string
    limit?: number
    mode?: 'fast' | 'deep'
    fastPath?: boolean
    disableQueryExpansion?: boolean
  }): Promise<{
    text?: string
    prompt?: string
    promptText?: string
    citations?: readonly MemoryRouterHitLike[]
    claims?: readonly MemoryRouterClaimEntry[]
    conflicts?: readonly MemoryConflictGroup[]
    retrieval?: MemoryRouterRetrieveLike
  }>
}

export interface AgentSpecSyncPort {
  syncFromDisk?(): Promise<unknown> | unknown
  syncAll?(): unknown
  syncDbToFile?(specId: string): unknown
  deleteSpec?(specId: string, opts?: { soft?: boolean; nowMs?: number }): boolean
  listSpecs?(owner: string): readonly AgentSpec[] | Promise<readonly AgentSpec[]>
  formatAvailableSubagentsPrompt?(owner: string): string
}

export interface SkillEntryLike {
  readonly name: string
  readonly description?: string
  readonly layer?: string
  readonly path?: string
  readonly content?: string
}

export interface SkillLoaderPort {
  listSkills?(): readonly SkillEntryLike[] | Promise<readonly SkillEntryLike[]>
  formatSkillIndexPrompt?(filterNames?: readonly string[]): string
  readSkill?(name: string): Promise<SkillEntryLike | string | null> | SkillEntryLike | string | null
  getSkill?(name: string): Promise<SkillEntryLike | string | null> | SkillEntryLike | string | null
}

export interface ChiefKnowledgeCitation {
  readonly knowledgeRevision?: string
  readonly claimRevision?: string
  readonly kbPageSha?: string
}

export interface ChiefToolContext {
  readonly summarizingWakeup?: boolean
  readonly owner: string
  readonly store: Store
  readonly clock: Clock
  readonly origin: MemoryOrigin
  readonly runId?: string
  readonly sessionId?: string
  readonly policyGate?: import('../policy/gate.ts').UnifiedPolicyGate
  readonly hookBus?: import('../hooks/bus.ts').HookBus
  readonly toolRegistry?: ToolRegistry
  readonly claimsStore?: { recordLearningSignal?(input: Record<string, unknown>): unknown }
  readonly ledger?: PersonalLedger
  readonly caps?: Capabilities
  readonly outboundGate?: OutboundGate
  readonly defaultProject?: string
  readonly grantVersion?: string
  readonly maxSensitivity?: SensitivityLevel
  readonly streamSensitivity?: (stream: Ref) => SensitivityLevel
  readonly entitySensitivity?: (entityKey: string) => SensitivityLevel
  readonly excludedStreams?: () => readonly Ref[]
  readonly dualBrain?: DualBrainKB
  readonly memoryRouter?: MemoryRouterPort
  readonly dreamEngine?: DreamEngine
  readonly harness?: HarnessEngine
  readonly harnessTools?: HarnessToolset
  readonly agentSpecSync?: AgentSpecSyncPort
  readonly skillLoader?: SkillLoaderPort
  readonly mcpClientHub?: { toChiefTools(): readonly McpShapeTool[] }
  readonly workspaceSensor?: { getLatest(owner: string): unknown }
  readonly evolutionService?: import('../knowledge/evolution/service.ts').EvolutionService
  readonly injectedEvolutionRules?: readonly import('../knowledge/evolution/causal-attribution.ts').AppliedRuleSnapshot[]
  readonly perceptionBridge?: import('../proactivity/perception-bridge.ts').PerceptionBridge
  readonly intentPlan?: import('./intent-router.ts').RecommendedHarnessPlan
  readonly egressBroker?: unknown
  readonly egressSessionToken?: string
  readonly workspaceRoot?: string
  readonly appliesTo?: readonly string[]
  readonly allowedRoots?: readonly string[]
  readonly triageModel?: import('../ports.ts').ModelPort
  readonly firstPartyModel?: boolean
  readonly onProactiveTurn?: (payload: {
    sessionId: string
    runId: string
    owner: string
    answer: string
    wakeups: number
  }) => void
  readonly memoryCitations?: readonly MemoryCitationLike[]
  readonly onMemoryCitation?: (citation: MemoryCitation) => void
  readonly onKnowledgeRef?: (ref: ChiefKnowledgeCitation) => void
  readonly getCitedKnowledgeRefs?: () => {
    knowledgeRevisions: readonly string[]
    claimRevisions: readonly string[]
    kbPageShas: readonly string[]
  }
  readonly onTaintObserved?: (sensitivity: SensitivityLevel, tags?: readonly string[]) => void
  readonly getTurnTaint?: () => { maxSensitivity: SensitivityLevel; taintTags: readonly string[] }
  readonly getCitedMemoryTrustTags?: () => readonly TrustTag[]
  readonly citedEventRefs?: ReadonlySet<string>
  readonly onCitation?: (ref: string) => void
  readonly onDraftCreated?: (idempotencyKey: string) => void
  /** Aborts when the caller stops waiting for this tool call. */
  readonly signal?: AbortSignal
}

export function createChiefTools(): readonly McpShapeTool[] {
  return wrapDeskToolsWithExplicitRuleProvenance(createDeskChiefTools())
}

export function createExtendedChiefTools(): readonly McpShapeTool[] {
  return [
    ...wrapDeskToolsWithExplicitRuleProvenance([
      ...createDeskChiefTools(),
      ...createClueChiefTools(),
    ]),
    ...createKbChiefTools(),
    ...createHarnessChiefTools(),
    ...createOwnerChiefTools(),
  ]
}

const CHIEF_ORCHESTRATION_TOOLS = immutableSet([
  'invoke_subagent', 'send_message', 'run_workflow',
  'harness_spawn', 'harness_board', 'harness_control', 'wait',
  'handoff_to_agent', 'define_agent', 'delete_agent_spec', 'create_task',
])

const CHIEF_KNOWLEDGE_WRITE_TOOLS = immutableSet([
  'record_memory', 'manage_memory', 'memory_write', 'write_knowledge_page',
  'create_watch', 'dream_now', 'revert_dream',
  'owner_rules', 'adjust_alerts', 'watch_name',
])

function inferChiefCategory(tool: McpShapeTool): ToolCategory {
  if (tool.readOnly) return 'read'
  if (CHIEF_ORCHESTRATION_TOOLS.has(tool.name)) return 'orchestration'
  if (CHIEF_KNOWLEDGE_WRITE_TOOLS.has(tool.name)) return 'local_write'
  return 'external_write'
}

export function registerChiefToolsInRegistry(
  registry: ToolRegistry,
  tools: readonly McpShapeTool[] = createExtendedChiefTools(),
  resolveCtx?: (sessionId?: string) => ChiefToolContext,
): void {
  const hasCanonicalKb = tools.some((t) => t.name === 'query_kb')
  for (const tool of tools) {
    if (tool.name === 'query_knowledge_base' && hasCanonicalKb) continue
    if (registry.get(tool.name)) continue
    const category = inferChiefCategory(tool)
    const defaultPolicy: ToolDefaultPolicy = (
      category === 'read' || category === 'orchestration' || category === 'local_write' || tool.name === 'create_draft'
    ) ? 'always_allow' : 'require_approval'
    const sandboxRequirement: ToolSandboxRequirement = 'in_process_safe'
    const replay = tool.replay ?? (tool.readOnly ? 'safe' : 'unsafe')
    const groundingExtractor = (args: unknown, result: unknown): GroundingReceipt[] => {
      const receipts: GroundingReceipt[] = []
      const resObj = result && typeof result === 'object' ? result as Record<string, unknown> : null
      if (resObj && Array.isArray(resObj.hits)) {
        for (const h of resObj.hits.slice(0, 6)) {
          if (!h || typeof h !== 'object') continue
          const hit = h as Record<string, unknown>
          const source = typeof hit.slug === 'string' && isScopedPage(hit.slug) ? hit.sourceRef : hit.slug
          const ref = String(source ?? hit.id ?? hit.sourceRef ?? hit.claimId ?? '').trim()
          if (!ref) continue
          receipts.push({
            kind: typeof hit.claimId === 'string' || typeof hit.slug === 'string' ? 'knowledge' : 'local_tool',
            ref,
            summary: String(hit.title ?? hit.excerpt ?? hit.summary ?? ref).slice(0, 200),
          })
        }
      }
      if (resObj && typeof resObj.idempotencyKey === 'string') {
        receipts.push({
          kind: 'local_tool',
          ref: `draft:${resObj.idempotencyKey}`,
          summary: `Draft ${resObj.idempotencyKey} created (${String(resObj.state ?? 'draft')})`,
        })
      }
      if (receipts.length === 0 && resObj && resObj.ok !== false) {
        const argRef = args && typeof args === 'object'
          ? String((args as Record<string, unknown>).slug ?? (args as Record<string, unknown>).id ?? (args as Record<string, unknown>).entityKey ?? (args as Record<string, unknown>).query ?? tool.name)
          : tool.name
        receipts.push({ kind: 'local_tool', ref: argRef.slice(0, 120), summary: `${tool.name} executed` })
      }
      return receipts
    }
    registry.register({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      readOnly: tool.readOnly,
      source: 'core',
      category,
      defaultPolicy,
      sandboxRequirement,
      groundingExtractor,
      replay,
      toolKind: tool.readOnly ? 'read' : 'chief',
      execute: (args, ctx) => {
        const parsed = tool.inputSchema.parse(args ?? {})
        const resolved = resolveCtx?.(ctx.sessionId)
        if (!resolved) throw new Error(`ChiefToolContext resolver required to invoke '${tool.name}'`)
        if (ctx.owner !== resolved.owner) throw new Error('Tool owner mismatch')
        return tool.execute(parsed, {
          ...resolved, runId: ctx.runId, sessionId: ctx.sessionId,
          ...(ctx.origin === 'agent_inferred' ? { origin: ctx.origin } : {}),
          maxSensitivity: ctx.maxSensitivity === 'normal' || resolved.maxSensitivity === 'normal'
            ? 'normal' : ctx.maxSensitivity === 'unknown' ? 'unknown' : resolved.maxSensitivity,
          signal: ctx.signal ?? resolved.signal,
          getTurnTaint: ctx.getTurnTaint ?? resolved.getTurnTaint,
          onTaintObserved: ctx.onTaintObserved ?? resolved.onTaintObserved,
          onMemoryCitation: ctx.onMemoryCitation ?? resolved.onMemoryCitation,
          citedEventRefs: ctx.citedEventRefs ?? resolved.citedEventRefs,
          onCitation: ctx.onCitation ?? resolved.onCitation,
        })
      },
    })
  }
}

export function toModelToolSpecs(tools: readonly McpShapeTool[]): ToolDefinitionSpec[] {
  return tools.map(tool => {
    const raw = zodToJsonSchema(tool.inputSchema, { $refStrategy: 'none' }) as Record<string, unknown>
    const { $schema: _ignored, ...parameters } = raw
    return { name: tool.name, description: tool.description, parameters }
  })
}

export interface ChiefToolTraceLike {
  turn: number
  name: string
  args: unknown
  ok: boolean
  elapsedMs: number
  summary: string
}

export interface ChiefAnswerValidationLike {
  outcome: 'accepted' | 'degraded'
  badge?: typeof UNVERIFIED_BADGE
  verdict?: Verdict
  violations: VerdictViolation[]
}

const LOCAL_ACTION_ONLY_TOOLS = immutableSet([
  'write_knowledge_page', 'manage_memory', 'owner_rules', 'adjust_alerts', 'watch_name',
  'invoke_subagent', 'send_message', 'run_workflow',
  'harness_spawn', 'harness_board',
  'harness_control', 'define_agent', 'delete_agent_spec', 'handoff_to_agent',
])
const UNEXEMPT_BUSINESS_COMPLETION_PHRASES = [
  '已发送', '已代发', '消息已发', '已回复', '审批已通过', '已审批',
  '已拒绝', '已合入', '已合并', '已解决', '已关闭', '构建成功', '流水线通过',
] as const
const UNEXEMPT_BUSINESS_COMPLETION_WORDS = [
  'merged', 'approved', 'rejected', 'resolved', 'closed', 'deployed', 'sent',
] as const

export function isLocalActionGroundedTurn(
  toolCalls: readonly ChiefToolTraceLike[],
  answer: string,
  draftKeys: readonly string[],
): boolean {
  if (draftKeys.length > 0 || toolCalls.length === 0) return false
  const hasOkLocal = toolCalls.some(t => t.ok && LOCAL_ACTION_ONLY_TOOLS.has(t.name))
  if (!hasOkLocal || toolCalls.some(t => !LOCAL_ACTION_ONLY_TOOLS.has(t.name))) return false
  const lower = answer.toLowerCase()
  return (
    !containsAnyPhrase(lower, UNEXEMPT_BUSINESS_COMPLETION_PHRASES) &&
    !containsAnyAsciiWord(lower, UNEXEMPT_BUSINESS_COMPLETION_WORDS)
  )
}

export function toContractGroundingReceipts(
  planeReceipts: readonly GroundingReceipt[],
  citedEntityKeys: ReadonlySet<string>,
  citedEventRefs: ReadonlySet<string>,
  citedDecisionRefs: ReadonlySet<string>,
): GroundingReceipt[] {
  return planeReceipts.map((r) => ({
    kind: r.kind === 'knowledge' ? 'knowledge'
      : citedEntityKeys.has(r.ref) ? 'entity'
      : citedEventRefs.has(r.ref) ? 'event'
      : citedDecisionRefs.has(r.ref) ? 'decision'
      : r.kind,
    ref: r.ref,
    ...(r.summary ? { summary: r.summary } : {}),
  }))
}

export function validateChiefFinalAnswer(
  answer: string,
  obligations: readonly ChiefObligationSummary[],
  entityKeys: ReadonlySet<string>,
  eventRefs: ReadonlySet<string>,
  baseCtx: Omit<ChiefToolContext, 'onCitation' | 'onDraftCreated'>,
  nowMs: number,
  draftKeys: readonly string[],
  toolCalls: readonly ChiefToolTraceLike[] = [],
  decisionRefs: ReadonlySet<string> = new Set(),
  groundingReceipts: readonly GroundingReceipt[] = [],
  citationsList: readonly string[] = [],
): { answer: string; validation: ChiefAnswerValidationLike } {
  const entities = new Map<string, EntityFreshnessEntry>()
  for (const key of entityKeys) {
    const cached = baseCtx.store.entity(key)
    if (cached) {
      entities.set(key, { lastConfirmedAt: cached.last_confirmed_at, freshness: cached.observation.freshness, error: cached.error })
    }
  }
  const receipts: GroundingReceipt[] = [
    ...groundingReceipts,
    ...[...eventRefs].map((ref) => ({ kind: 'event' as const, ref })),
    ...[...decisionRefs].map((ref) => ({ kind: 'decision' as const, ref, summary: 'confirmed' })),
  ]
  const outcome = validateConversationalResponse(
    {
      answer,
      groundingReceipts: receipts,
      toolCalls: toolCalls.map(t => ({ toolName: t.name, ok: t.ok })),
      citations: [...new Set([...citationsList, ...entityKeys, ...eventRefs])],
      obligations,
    },
    { now: new Date(nowMs), allowedEvents: eventRefs, entities, domainReceiptKeywords: baseCtx.store.context?.packRegistry.allDomainContractKeywords() },
  )
  if (outcome.ok) return { answer: outcome.answer, validation: { outcome: 'accepted', violations: [] } }
  const degraded = degradeChiefAnswer(obligations)
  const draftNotice = draftKeys.length > 0 ? '；草稿已生成，等待你确认后才会发送。' : ''
  return {
    answer: `${outcome.answer}${draftNotice}`,
    validation: { outcome: 'degraded', badge: outcome.badge ?? degraded.badge, verdict: degraded.verdict, violations: outcome.violations },
  }
}
