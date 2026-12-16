import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import { freshnessOf, type Capabilities } from '../capabilities.ts'
import type { Clock } from '../clock.ts'
import { buildFunnelView } from '../derive/funnel.ts'
import { messageRefSchema, participantRefSchema, plainText, sendModes, streamSchema, type Change, type Ref } from '../domain.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import type { DreamEngine } from '../knowledge/dream.ts'
import { isDreamConsolidationAllowed } from '../knowledge/dream.ts'
import type { HarnessEngine } from '../harness/engine.ts'
import { createLcmTools, lcmDescribeSchema, lcmExpandSchema, lcmGrepSchema } from '../harness/lcm.ts'
import {
  isExternalCliRuntime,
  isSensitivityPermitted,
  providerCeilingSchema,
  sandboxTierSchema,
  sensitivityFromTaintTags,
  workspaceModeV4Schema,
  type AgentSpec,
  type ToolReplayPolicy,
} from '../harness/schema.ts'
import type { HarnessToolset } from '../harness/tools.ts'
import type { ToolRegistry } from '../tools/registry.ts'
import {
  extractMemoryTrustTags,
  normalizeTrustTag,
  TRUST_TAGS,
  type MemoryCitation,
  type MemoryCitationLike,
  type TrustTag,
} from '../knowledge/trust.ts'
import type { ToolDefinitionSpec } from '../model/local-gateway.ts'
import type { CreateDraftInput, OutboundGate } from '../outbound/gate.ts'
import { OutboundError } from '../outbound/intents.ts'
import type { PersonalLedger } from '../personal-ledger.ts'
import type { Store } from '../storage/store.ts'
import type { MemoryOrigin, MemorySection } from '../storage/super-agent.ts'

export type SensitivityLevel = 'normal' | 'l4' | 'unknown'

/**
 * Pure TypeScript tool contract intentionally isomorphic to MCP (`name`, `description`, `inputSchema`, `execute`).
 * Phase 1 runs in-process with zero extra ports; Phase 2 wraps this exact list into an MCP server in ~50 lines.
 */
export interface McpShapeTool<I = unknown, O = unknown> {
  readonly name: string
  readonly description: string
  readonly inputSchema: z.ZodType<I, z.ZodTypeDef, unknown>
  readonly readOnly: boolean
  /** Crash-recovery replay policy (`'safe'` auto-replays, default `'unsafe'` reports interruption). */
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
  }): Promise<{
    text?: string
    prompt?: string
    promptText?: string
    citations?: readonly MemoryRouterHitLike[]
    claims?: readonly MemoryRouterClaimEntry[]
    retrieval?: MemoryRouterRetrieveLike
  }>
}

export interface AgentSpecSyncPort {
  syncFromDisk?(): Promise<unknown> | unknown
  syncAll?(): unknown
  syncDbToFile?(specId: string): unknown
  deleteSpec?(specId: string, opts?: { soft?: boolean; nowMs?: number }): boolean
  writeSpecToDisk?(spec: AgentSpec): Promise<unknown> | unknown
  deleteSpecFromDisk?(specId: string): Promise<unknown> | unknown
  listSpecs?(owner: string): readonly AgentSpec[] | Promise<readonly AgentSpec[]>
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
  /** Optional ceiling (`'normal'` blocks `l4`/`unknown` chats — ready for Phase 2 external harness MCP wrap). */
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
  readonly onCitation?: (ref: string) => void
  readonly onDraftCreated?: (idempotencyKey: string) => void
}

function isSensitivityAllowed(level: SensitivityLevel, maxSensitivity?: SensitivityLevel): boolean {
  if (!maxSensitivity || maxSensitivity === 'l4') return true
  if (maxSensitivity === 'unknown') return level !== 'l4'
  return level === 'normal'
}

function isStreamAllowed(stream: Ref | string, ctx: ChiefToolContext): boolean {
  if (!ctx.maxSensitivity || ctx.maxSensitivity === 'l4') return true
  const level = ctx.streamSensitivity ? ctx.streamSensitivity(stream as Ref) : 'unknown'
  return isSensitivityAllowed(level, ctx.maxSensitivity)
}

function isEntityAllowed(entityKey: string, ctx: ChiefToolContext): boolean {
  if (!ctx.maxSensitivity || ctx.maxSensitivity === 'l4') return true
  if (ctx.entitySensitivity) {
    const level = ctx.entitySensitivity(entityKey)
    if (!isSensitivityAllowed(level, ctx.maxSensitivity)) return false
  }
  if (/(?:^|[:/_-])l4(?:$|[:/_-])|private[-_]brain/iu.test(entityKey)) {
    return false
  }
  const observeHits = ctx.store.superAgent.listObserve(ctx.owner, { limit: 500 })
  for (const row of observeHits) {
    if (row.entityKey !== entityKey) continue
    if (row.sensitivityBlocked || !isSensitivityAllowed(row.sensitivity, ctx.maxSensitivity)) {
      return false
    }
    if (row.stream && !isStreamAllowed(row.stream, ctx)) {
      return false
    }
  }
  const candidateHits = ctx.store.superAgent.listCandidates(ctx.owner, { limit: 2000 })
  for (const cand of candidateHits) {
    if (cand.entityKey !== entityKey) continue
    if (cand.stream && !isStreamAllowed(cand.stream, ctx)) {
      return false
    }
  }
  const ledgerGroups = ctx.store.ledger('1970-01-01T00:00:00.000Z')
  const allObs = [
    ...ledgerGroups.pending_me,
    ...ledgerGroups.waiting_other,
    ...ledgerGroups.done_today,
    ...ledgerGroups.life,
  ]
  for (const ob of allObs) {
    if (ob.entityKey !== entityKey) continue
    if (ob.streams.some(s => !isStreamAllowed(s, ctx))) {
      return false
    }
  }
  if (!ctx.entitySensitivity) {
    const level = ctx.streamSensitivity ? ctx.streamSensitivity(entityKey as Ref) : 'unknown'
    if (!isSensitivityAllowed(level, ctx.maxSensitivity)) return false
  }
  return true
}

function isMemoryRecordAllowed(
  record: { project: string, key: string, sourceRef: string, sensitivity?: SensitivityLevel },
  ctx: ChiefToolContext,
): boolean {
  if (!ctx.maxSensitivity || ctx.maxSensitivity === 'l4') return true
  let level: SensitivityLevel = record.sensitivity ?? 'normal'
  if (level === 'normal') {
    const combined = `${record.project}\0${record.key}\0${record.sourceRef}`
    if (/\b(?:l4|private-brain|private_brain|secret|credential|password)\b/iu.test(combined)) {
      level = 'l4'
    } else if (ctx.streamSensitivity && record.sourceRef.startsWith('ref:')) {
      level = ctx.streamSensitivity(record.sourceRef as Ref)
    }
  }
  return isSensitivityAllowed(level, ctx.maxSensitivity)
}

function scrubLegacyTierTokens(text: string): string {
  return text
    .replace(/（默认归入\s*L[0-3]\s*待核）/gu, '（简报待核）')
    .replace(/\b[LT][0-3]\b/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

function resolveAuthorName(row: Change, store: Store): string | undefined {
  const fromDir = store.participantName(row.author)
  if (fromDir) return fromDir
  if (row.raw && typeof row.raw === 'object' && !Array.isArray(row.raw)) {
    const raw = row.raw as Record<string, unknown>
    const candidate = raw.sender_name ?? raw.senderName ?? raw.author_name ?? raw.authorName
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  return undefined
}

function compactMessage(row: Change, store: Store, maxChars = 400) {
  const text = row.content ? plainText(row.content).replace(/\s+/g, ' ').trim() : ''
  const authorName = resolveAuthorName(row, store)
  return {
    id: row.id,
    stream: row.stream,
    author: row.author,
    ...(authorName ? { authorName } : {}),
    authorKind: row.authorKind,
    isSelf: row.isSelf,
    occurredAt: row.occurredAt,
    ...(row.replyTo ? { replyTo: row.replyTo } : {}),
    ...(row.thread ? { thread: row.thread } : {}),
    text: text.length > maxChars ? `${text.slice(0, maxChars)}…` : text,
  }
}

const searchEventsSchema = z.object({
  query: z.string().trim().min(1).max(120).describe('关键词（支持 1–2 字中文及 3+ 字符全文检索）'),
  stream: streamSchema.optional().describe('可选：限定会话 ref'),
  author: participantRefSchema.optional().describe('可选：限定发送者 ref'),
  since: z.string().optional().describe('可选：起始 ISO 时间'),
  until: z.string().optional().describe('可选：结束 ISO 时间'),
  limit: z.number().int().min(1).max(20).optional().describe('最多返回条数（默认 10，最大 20）'),
}).strict()

const getThreadSchema = z.object({
  stream: streamSchema.describe('会话 ref'),
  anchor: messageRefSchema.describe('锚点消息 ref'),
  radius: z.number().int().min(0).max(20).optional().describe('前后各取多少条上下文（默认 6，最大 20）'),
}).strict()

const listObligationsSchema = z.object({
  disposition: z.enum(['all', 'interrupt', 'pending_me', 'waiting_other', 'brief', 'done_today', 'snoozed']).optional().describe('按语义处置过滤（默认 all）'),
  project: z.string().trim().min(1).optional().describe('可选：按项目名过滤'),
  limit: z.number().int().min(1).max(50).optional().describe('每类最多返回条数（默认 25）'),
}).strict()

const getEntityStatusSchema = z.object({
  entityKey: z.string().trim().min(1).max(256).describe('业务实体 ref（如 BPM/MR/Oncall/安全风险/chat entity）'),
  refresh: z.boolean().optional().describe('仅在缓存过期且确实需要最新状态时设 true 触发单飞刷新（默认 false）'),
}).strict()

const manageMemorySchema = z.object({
  action: z.enum(['list', 'write', 'undo']).describe('list 查询；write 写入或提议；undo 撤销上次修改'),
  section: z.enum(['user', 'soul', 'memory', 'fact']).optional().describe('记忆分区（write 必填）'),
  project: z.string().trim().min(1).max(120).optional().describe('项目作用域（默认 global）'),
  key: z.string().trim().min(1).max(120).optional().describe('键名（write 必填）'),
  value: z.string().trim().min(1).max(2000).optional().describe('内容（write 必填）'),
  reason: z.string().trim().max(300).optional().describe('原因说明'),
  sourceRef: z.string().trim().max(256).optional().describe('来源证据 ref'),
  memoryId: z.string().trim().min(1).max(128).optional().describe('记忆 ID（undo 必填）'),
}).strict()

const createDraftSchema = z.object({
  target: streamSchema.describe('目标会话 ref'),
  targetKind: z.enum(['dm', 'group', 'topic', 'agent']).describe('目标会话类型'),
  text: z.string().trim().min(1).max(2000).describe('草稿正文（绝不会自动发送，必须由本人审批）'),
  replyTo: messageRefSchema.optional().describe('可选：回复哪条消息'),
  project: z.string().trim().min(1).max(120).optional().describe('所属项目'),
  sourceRef: z.string().trim().min(1).max(256).describe('触发本草稿的证据 ref 或待办 ID'),
  audience: z.array(participantRefSchema).default([]).describe('目标受众 participant ref 列表'),
  actionKind: z.enum(['message', 'business_write', 'git_push_or_mr']).optional().describe('动作类别，用于红线检查'),
  contextScopeKey: z.string().trim().min(1).max(256).optional().describe('可选：用于防过期的上下文锁键（默认 target）'),
  ownerHasSentToTarget: z.boolean().optional().describe('本人是否曾向该私聊对象发过消息'),
  ownerHasPostedInTarget: z.boolean().optional().describe('本人是否曾在该群发过消息'),
  memoryTrustTags: z.array(z.enum(TRUST_TAGS)).optional().describe('本草稿引用的记忆可信标签（用于 Loophole 5 安全降级）'),
  knowledgeRevisions: z.array(z.string().trim().min(1)).optional().describe('可选：显式引用的 KB/知识修订版本列表'),
  claimRevisions: z.array(z.string().trim().min(1)).optional().describe('可选：显式引用的结构化 claim 修订列表'),
  kbPageShas: z.array(z.string().trim().min(1)).optional().describe('可选：显式引用的 KB 页面 SHA 列表'),
}).strict()

export function createChiefTools(): readonly McpShapeTool[] {
  const searchEvents: McpShapeTool<z.infer<typeof searchEventsSchema>> = {
    name: 'search_events',
    description: '在本地归档消息中检索历史证据（支持 1–2 字中文 LIKE 回退和 3+ 字符全文索引）。只读。',
    inputSchema: searchEventsSchema,
    readOnly: true,
    execute(input, ctx) {
      if (input.stream && !isStreamAllowed(input.stream, ctx)) {
        return { blocked: true, reason: 'sensitivity_restricted', items: [] }
      }
      const rows = ctx.store.searchEvents(input.query, {
        stream: input.stream,
        author: input.author,
        since: input.since,
        until: input.until,
        limit: input.limit ?? 10,
        excludeStreams: ctx.excludedStreams?.(),
      }).filter(r => isStreamAllowed(r.stream, ctx))
      for (const r of rows) {
        ctx.onCitation?.(r.id)
        if (ctx.streamSensitivity) {
          const sens = ctx.streamSensitivity(r.stream)
          if (sens !== 'normal') ctx.onTaintObserved?.(sens, [`stream:${r.stream}`])
        }
      }
      return {
        count: rows.length,
        items: rows.map(r => compactMessage(r, ctx.store)),
      }
    },
  }

  const getThread: McpShapeTool<z.infer<typeof getThreadSchema>> = {
    name: 'get_thread',
    description: '读取指定会话中某条锚点消息前后的原始上下文窗口（已过滤撤回消息）。只读。',
    inputSchema: getThreadSchema,
    readOnly: true,
    execute(input, ctx) {
      if (!isStreamAllowed(input.stream, ctx)) {
        return { blocked: true, reason: 'sensitivity_restricted', items: [] }
      }
      const res = ctx.store.threadContext(input.stream, input.anchor, input.radius ?? 6)
      if (!res) return { found: false, items: [] }
      for (const r of res.items) {
        ctx.onCitation?.(r.id)
        if (ctx.streamSensitivity) {
          const sens = ctx.streamSensitivity(r.stream)
          if (sens !== 'normal') ctx.onTaintObserved?.(sens, [`stream:${r.stream}`])
        }
      }
      return {
        found: true,
        stream: res.stream,
        focus: res.focus,
        contextRev: ctx.store.superAgent.getContextRev(ctx.owner, res.stream),
        items: res.items.map(r => compactMessage(r, ctx.store)),
      }
    },
  }

  const listObligations: McpShapeTool<z.infer<typeof listObligationsSchema>> = {
    name: 'list_obligations',
    description: '纯本地读取物化后的语义分层待办（立即打断/待你处理/等对方/简报）、今日已完成与已延后项（不触发实时外部请求）。只读。',
    inputSchema: listObligationsSchema,
    readOnly: true,
    execute(input, ctx) {
      const now = ctx.clock.now()
      const cap = input.limit ?? 25
      const funnel = ctx.ledger
        ? ctx.ledger.readMaterialized(ctx.owner, now).funnel
        : (() => {
            const midnight = new Date(now)
            midnight.setHours(0, 0, 0, 0)
            const raw = ctx.store.ledger(midnight.toISOString())
            const obs = [...raw.pending_me, ...raw.waiting_other, ...raw.done_today, ...raw.life]
            const cands = ctx.store.superAgent.listCandidates(ctx.owner)
            const stats = ctx.store.superAgent.observeStats(ctx.owner)
            return buildFunnelView(obs, cands, now.getTime(), stats.sensitivityBlocked)
          })()

      let sensitivityFiltered = 0
      const isFunnelEntryAllowed = (entry: (typeof funnel.L1)[number]): boolean => {
        if (!ctx.maxSensitivity || ctx.maxSensitivity === 'l4') return true
        const streams = new Set<string>()
        if (entry.stream) streams.add(entry.stream)
        if (entry.candidate?.stream) streams.add(entry.candidate.stream)
        if (entry.item?.streams) {
          for (const s of entry.item.streams) streams.add(s)
        }
        const entityKey = entry.candidate?.entityKey ?? entry.item?.entityKey ?? null
        if (streams.size === 0 && !entityKey) {
          sensitivityFiltered += 1
          return false
        }
        for (const s of streams) {
          if (!isStreamAllowed(s, ctx)) {
            sensitivityFiltered += 1
            return false
          }
        }
        if (entityKey && !isEntityAllowed(entityKey, ctx)) {
          sensitivityFiltered += 1
          return false
        }
        return true
      }

      const isObligationAllowed = (ob: (typeof funnel.done_today)[number]): boolean => {
        if (!ctx.maxSensitivity || ctx.maxSensitivity === 'l4') return true
        if (ob.streams.length === 0 && !ob.entityKey) {
          sensitivityFiltered += 1
          return false
        }
        if (ob.streams.some(s => !isStreamAllowed(s, ctx))) {
          sensitivityFiltered += 1
          return false
        }
        if (ob.entityKey && !isEntityAllowed(ob.entityKey, ctx)) {
          sensitivityFiltered += 1
          return false
        }
        return true
      }

      const interruptAll = funnel.dispositions.interrupt.filter(isFunnelEntryAllowed)
      const ledgerAllowed = funnel.dispositions.ledger.filter(isFunnelEntryAllowed)
      const pendingMeAll = ledgerAllowed.filter(entry =>
        entry.item?.state !== 'waiting_other' && entry.item?.direction !== 'owed_by_other',
      )
      const waitingOtherAll = ledgerAllowed.filter(entry =>
        entry.item?.state === 'waiting_other' || entry.item?.direction === 'owed_by_other',
      )
      const briefAll = funnel.dispositions.brief.filter(isFunnelEntryAllowed)
      const doneTodayAll = funnel.done_today.filter(isObligationAllowed)
      const snoozedAll = funnel.snoozed.filter(isObligationAllowed)

      const filterProject = <T extends { project?: string }>(items: readonly T[]) =>
        (input.project ? items.filter(i => i.project === input.project) : items).slice(0, cap)

      const summarizeFunnel = (
        items: typeof funnel.L1,
        semanticDisposition: 'interrupt' | 'pending_me' | 'waiting_other' | 'brief',
      ) =>
        filterProject(items).map(entry => {
          ctx.onCitation?.(entry.id)
          if (ctx.streamSensitivity) {
            const streams = [
              entry.stream,
              entry.candidate?.stream,
              ...(entry.item?.streams ?? []),
            ].filter((s): s is Ref => typeof s === 'string' && s.startsWith('ref:'))
            for (const s of streams) {
              const sens = ctx.streamSensitivity(s)
              if (sens !== 'normal') ctx.onTaintObserved?.(sens, [`stream:${s}`])
            }
          }
          return {
            disposition: semanticDisposition,
            kind: entry.kind,
            id: entry.id,
            title: scrubLegacyTierTokens(entry.title),
            project: entry.project,
            category: entry.category,
            confidence: entry.confidence,
            urgency: entry.urgency,
            freshness: entry.freshness ?? 'UNVERIFIED',
            dueAt: entry.dueAt ?? null,
            reason: scrubLegacyTierTokens(entry.reason ?? ''),
            ...(entry.candidate?.entityKey ? { entityKey: entry.candidate.entityKey } : {}),
            ...(entry.candidate?.anchor ? { anchor: entry.candidate.anchor, stream: entry.candidate.stream } : {}),
            ...(entry.item?.entityKey ? { entityKey: entry.item.entityKey, direction: entry.item.direction } : {}),
          }
        })

      const counts = {
        interrupt: interruptAll.length,
        pending_me: pendingMeAll.length,
        waiting_other: waitingOtherAll.length,
        brief: briefAll.length,
        suppress: funnel.counts.suppress + sensitivityFiltered,
        done_today: doneTodayAll.length,
        snoozed: snoozedAll.length,
        total_open: interruptAll.length + pendingMeAll.length + waitingOtherAll.length + briefAll.length,
        sensitivity_blocked: funnel.counts.sensitivity_blocked + sensitivityFiltered,
      }

      const mode = input.disposition ?? 'all'
      return {
        asOf: now.toISOString(),
        counts,
        ...(mode === 'all' || mode === 'interrupt' ? { interrupt: summarizeFunnel(interruptAll, 'interrupt') } : {}),
        ...(mode === 'all' || mode === 'pending_me' ? { pending_me: summarizeFunnel(pendingMeAll, 'pending_me') } : {}),
        ...(mode === 'all' || mode === 'waiting_other' ? { waiting_other: summarizeFunnel(waitingOtherAll, 'waiting_other') } : {}),
        ...(mode === 'all' || mode === 'brief' ? { brief: summarizeFunnel(briefAll, 'brief') } : {}),
        ...(mode === 'all' || mode === 'done_today' ? {
          done_today: doneTodayAll.slice(0, cap).map(o => ({
            id: o.id,
            title: scrubLegacyTierTokens(o.conclusion),
            category: o.category,
            entityKey: o.entityKey,
          })),
        } : {}),
        ...(mode === 'all' || mode === 'snoozed' ? {
          snoozed: snoozedAll.slice(0, cap).map(o => ({
            id: o.id,
            title: scrubLegacyTierTokens(o.conclusion),
            category: o.category,
            entityKey: o.entityKey,
          })),
        } : {}),
      }
    },
  }

  const getEntityStatus: McpShapeTool<z.infer<typeof getEntityStatusSchema>> = {
    name: 'get_entity_status',
    description: '查询业务系统（SoR）实体的热记忆状态及新鲜度（FRESH/SWR/EXPIRED），可选触发一次单飞刷新。只读。',
    inputSchema: getEntityStatusSchema,
    readOnly: true,
    async execute(input, ctx) {
      if (!isEntityAllowed(input.entityKey, ctx)) {
        return { found: false, blocked: true, reason: 'sensitivity_restricted' }
      }
      const contextRev = ctx.store.superAgent.getContextRev(ctx.owner, input.entityKey)
      if (input.refresh && ctx.caps) {
        try {
          const live = await ctx.caps.entity(input.entityKey)
          if (live) {
            ctx.onCitation?.(input.entityKey)
            if (ctx.entitySensitivity) {
              const sens = ctx.entitySensitivity(input.entityKey)
              if (sens !== 'normal') ctx.onTaintObserved?.(sens, [`entity:${input.entityKey}`])
            } else if (/(?:^|[:/_-])l4(?:$|[:/_-])|private[-_]brain/iu.test(input.entityKey)) {
              ctx.onTaintObserved?.('l4', ['entity:l4'])
            }
            return { found: true, refreshed: true, contextRev, ...live }
          }
        } catch (error) {
          const cached = ctx.store.entity(input.entityKey)
          return {
            found: !!cached,
            refreshed: false,
            refreshError: error instanceof Error ? error.message : String(error),
            contextRev,
            ...(cached ? {
              entityKey: cached.observation.entityKey,
              entityType: cached.observation.entityType,
              freshness: freshnessOf({ last_confirmed_at: cached.last_confirmed_at, freshness: cached.observation.freshness }, ctx.clock.now()),
              last_confirmed_at: cached.last_confirmed_at,
              last_changed_at: cached.last_changed_at,
              fields: cached.observation.fields,
              error: cached.error,
            } : {}),
          }
        }
      }
      const cached = ctx.store.entity(input.entityKey)
      if (!cached) {
        return { found: false, contextRev }
      }
      ctx.onCitation?.(input.entityKey)
      if (ctx.entitySensitivity) {
        const sens = ctx.entitySensitivity(input.entityKey)
        if (sens !== 'normal') ctx.onTaintObserved?.(sens, [`entity:${input.entityKey}`])
      } else if (/(?:^|[:/_-])l4(?:$|[:/_-])|private[-_]brain/iu.test(input.entityKey)) {
        ctx.onTaintObserved?.('l4', ['entity:l4'])
      }
      return {
        found: true,
        refreshed: false,
        contextRev,
        entityKey: cached.observation.entityKey,
        entityType: cached.observation.entityType,
        freshness: freshnessOf({ last_confirmed_at: cached.last_confirmed_at, freshness: cached.observation.freshness }, ctx.clock.now()),
        last_confirmed_at: cached.last_confirmed_at,
        last_changed_at: cached.last_changed_at,
        fields: cached.observation.fields,
        error: cached.error,
      }
    },
  }

  const manageMemory: McpShapeTool<z.infer<typeof manageMemorySchema>> = {
    name: 'manage_memory',
    description: '读取、写入或撤销本人长期记忆。安全边界：本人本地直接指示立即生效且可撤销；来自外部消息的推断一律进入待确认学习队列，绝不直接改写规则。',
    inputSchema: manageMemorySchema,
    readOnly: false,
    execute(input, ctx) {
      const at = ctx.clock.now().getTime()
      if (input.action === 'list') {
        const allItems = ctx.store.superAgent.listMemory(ctx.owner, {
          section: input.section as MemorySection | undefined,
          project: input.project,
        })
        const items = allItems.filter(rec => isMemoryRecordAllowed(rec, ctx))
        for (const rec of items) {
          const trustTag: TrustTag = rec.sourceRef.startsWith('dream:')
            ? 'agent_dreamed'
            : rec.sourceRef.startsWith('im:')
              ? 'third_party_untrusted'
              : 'owner_verified'
          ctx.onMemoryCitation?.({
            trustTag,
            sensitivity: isMemoryRecordAllowed(rec, { ...ctx, maxSensitivity: 'normal' }) ? 'normal' : 'l4',
            slug: `${rec.section}/${rec.project}/${rec.key}`,
            sourceRef: rec.sourceRef,
          })
        }
        return {
          items,
          pendingLearnings: ctx.store.superAgent.listLearnings(ctx.owner, 'pending').length,
        }
      }
      if (input.action === 'undo') {
        if (ctx.origin !== 'owner_local') {
          return { ok: false, error: '只有本人本地会话可直接撤销记忆' }
        }
        if (!input.memoryId) return { ok: false, error: 'undo 需要提供 memoryId' }
        const undone = ctx.store.superAgent.undoMemory(ctx.owner, input.memoryId, at)
        return undone ? { ok: true, record: undone } : { ok: false, error: '未找到该记忆条目' }
      }
      if (!input.section || !input.key || !input.value) {
        return { ok: false, error: 'write 需要提供 section、key 和 value' }
      }
      const res = ctx.store.superAgent.writeMemory({
        owner: ctx.owner,
        section: input.section,
        project: input.project ?? 'global',
        key: input.key,
        value: input.value,
        reason: input.reason,
        sourceRef: input.sourceRef ?? (ctx.origin === 'agent_inferred' ? 'agent:inferred' : undefined),
        origin: ctx.origin,
        at,
      })
      return res.applied
        ? { ok: true, mode: 'applied_direct', record: res.record }
        : { ok: true, mode: 'queued_for_review', proposal: res.proposal }
    },
  }

  const createDraft: McpShapeTool<z.infer<typeof createDraftSchema>> = {
    name: 'create_draft',
    description: '在 OutboundGate WAL 中创建一条绑定 contextRev 的外发草稿。绝不自动发送，必须等本人审批后才会外发。',
    inputSchema: createDraftSchema,
    readOnly: false,
    execute(input, ctx) {
      if (!ctx.outboundGate) {
        return { ok: false, error: 'OutboundGate 未启用，当前无法创建草稿' }
      }
      if (ctx.origin !== 'owner_local' && ctx.origin !== 'agent_inferred') {
        throw new OutboundError(403, 'p1_manual_only', '只有本人主动发起的会话或受控 Agent 会话允许创建外发草稿')
      }
      const targetSensitivity: SensitivityLevel = ctx.streamSensitivity
        ? ctx.streamSensitivity(input.target)
        : 'unknown'
      if (ctx.maxSensitivity === 'normal' && targetSensitivity === 'l4') {
        throw new OutboundError(403, 'p1_manual_only', '高敏会话禁止从外部受限会话创建草稿')
      }
      const isAgentOrigin = ctx.origin === 'agent_inferred'
      const scopeKey = input.contextScopeKey ?? input.target
      const contextRev = ctx.store.superAgent.getContextRev(ctx.owner, scopeKey)
      const op = input.replyTo
        ? { kind: 'reply' as const, target: input.replyTo, text: input.text }
        : { kind: 'send' as const, text: input.text }

      // Loophole 5: collect all cited memory trustTags from input, session citations, and dual-brain sourceRef
      const collectedTrustTags = new Set<TrustTag>([
        ...(input.memoryTrustTags ?? []),
        ...extractMemoryTrustTags(ctx.memoryCitations ?? []),
        ...(ctx.getCitedMemoryTrustTags?.() ?? []),
      ])
      const citedRefs = ctx.getCitedKnowledgeRefs?.()
      const knowledgeRevisionsSet = new Set<string>([
        ...(input.knowledgeRevisions ?? []),
        ...(citedRefs?.knowledgeRevisions ?? []),
      ])
      const claimRevisionsSet = new Set<string>([
        ...(input.claimRevisions ?? []),
        ...(citedRefs?.claimRevisions ?? []),
      ])
      const kbPageShasSet = new Set<string>([
        ...(input.kbPageShas ?? []),
        ...(citedRefs?.kbPageShas ?? []),
      ])

      const caller = ctx.origin === 'owner_local' && ctx.maxSensitivity !== 'normal' ? 'owner' : 'external'
      const recordDualBrainPageRevision = (brain: 'work' | 'private', slug: string) => {
        if (!ctx.dualBrain) return
        if (caller === 'external' && brain === 'private') return
        const page = ctx.dualBrain.readPage(brain, slug, caller)
        if (!page) return
        collectedTrustTags.add(page.trustTag)
        let sha: string | undefined
        try {
          sha = ctx.dualBrain.getHeadSha(brain)
        } catch {
          sha = undefined
        }
        knowledgeRevisionsSet.add(sha ? `${brain}:${slug}@${sha}` : `${brain}:${slug}`)
        if (sha) {
          kbPageShasSet.add(`${brain}:${slug}:${sha}`)
        }
      }

      if (ctx.dualBrain) {
        for (const item of ctx.memoryCitations ?? []) {
          if (item && typeof item === 'object' && 'brain' in item && 'slug' in item) {
            const c = item as MemoryCitation
            if ((c.brain === 'work' || c.brain === 'private') && c.slug) {
              recordDualBrainPageRevision(c.brain, c.slug)
            }
          }
        }
        const refMatch = /^(?:kb:)?(work|private):([^\s]+)$/u.exec(input.sourceRef.trim())
        if (refMatch) {
          recordDualBrainPageRevision(refMatch[1] as 'work' | 'private', refMatch[2]!)
        }
      }

      const memoryTrustTags = [...collectedTrustTags].sort()
      const knowledgeRevisions = [...knowledgeRevisionsSet].sort()
      const claimRevisions = [...claimRevisionsSet].sort()
      const kbPageShas = [...kbPageShasSet].sort()

      const draftPayload: CreateDraftInput & {
        claimRevisions?: readonly string[]
        kbPageShas?: readonly string[]
      } = {
        owner: ctx.owner,
        initiatedBy: 'owner',
        project: input.project ?? ctx.defaultProject ?? 'default',
        sourceRef: input.sourceRef,
        target: input.target,
        targetKind: input.targetKind,
        op,
        knowledgeRevisions,
        audience: input.audience,
        grantVersion: ctx.grantVersion ?? 'local-v1',
        provenance: [{
          kind: 'conversation',
          ref: input.target,
          sensitivity: targetSensitivity,
        }],
        actionKind: input.actionKind ?? 'message',
        contextScopeKey: scopeKey,
        contextRev,
        contactRef: input.target,
        category: 'general',
        ...(memoryTrustTags.length > 0 ? { memoryTrustTags } : {}),
        ...(claimRevisions.length > 0 ? { claimRevisions } : {}),
        ...(kbPageShas.length > 0 ? { kbPageShas } : {}),
        ...(isAgentOrigin ? { isChildSession: true, requestedSendMode: 'default' as const } : {}),
        ...(input.ownerHasSentToTarget !== undefined ? { ownerHasSentToTarget: input.ownerHasSentToTarget } : {}),
        ...(input.ownerHasPostedInTarget !== undefined ? { ownerHasPostedInTarget: input.ownerHasPostedInTarget } : {}),
      }

      const intent = ctx.outboundGate.createDraft(draftPayload)
      ctx.onDraftCreated?.(intent.idempotencyKey)
      return {
        ok: true,
        idempotencyKey: intent.idempotencyKey,
        state: intent.state,
        requiresApproval: true,
        sent: false,
        origin: ctx.origin,
        sendMode: intent.sendMode ?? 'default',
        ...(memoryTrustTags.length > 0 ? { memoryTrustTags } : {}),
        knowledgeRevisions,
        ...(claimRevisions.length > 0 ? { claimRevisions } : {}),
        ...(kbPageShas.length > 0 ? { kbPageShas } : {}),
        contextScopeKey: scopeKey,
        contextRev,
        redLines: intent.redLines,
        audienceWarnings: intent.audienceWarnings,
      }
    },
  }

  return [
    searchEvents as McpShapeTool,
    getThread as McpShapeTool,
    listObligations as McpShapeTool,
    getEntityStatus as McpShapeTool,
    manageMemory as McpShapeTool,
    createDraft as McpShapeTool,
  ]
}

/**
 * Extended Chief tools exposing the living `DualBrainKB`, `DreamEngine`, and 2026 dynamic `HarnessEngine`
 * (`spawn`, shared board, status/control, workflow orchestration) under strict `isAgentTurn: true` guardrails.
 * Kept additive beside `createChiefTools()` so callers requiring the minimal 6-tool surface stay untouched.
 */
export function createExtendedChiefTools(): readonly McpShapeTool[] {
  const base = createChiefTools()

  async function executeKbQuery(
    input: { query: string, brain?: 'work' | 'private' | 'both', limit?: number },
    ctx: ChiefToolContext,
  ) {
    if (!ctx.memoryRouter && !ctx.dualBrain) {
      return { ok: false, error: 'MemoryRouter and DualBrainKB are not configured on this host', hits: [] }
    }
    const caller = ctx.origin === 'owner_local' ? 'owner' : 'external'
    const maxSens: SensitivityLevel = caller === 'external'
      ? 'normal'
      : (ctx.maxSensitivity ?? 'l4')
    const brains: Array<'work' | 'private'> | undefined =
      input.brain === 'work' ? ['work']
      : input.brain === 'private' ? (caller === 'owner' && maxSens !== 'normal' ? ['private'] : ['work'])
      : undefined
    const limit = input.limit ?? 6

    if (ctx.memoryRouter) {
      const routerRes = ctx.memoryRouter.retrieve
        ? await ctx.memoryRouter.retrieve({
            query: input.query,
            owner: ctx.owner,
            caller,
            maxSensitivity: maxSens,
            ...(brains ? { brains } : {}),
            limit,
          })
        : ctx.memoryRouter.search
          ? await ctx.memoryRouter.search({
              query: input.query,
              owner: ctx.owner,
              caller,
              maxSensitivity: maxSens,
              ...(brains ? { brains } : {}),
              limit,
            })
          : undefined

      if (routerRes) {
        const rawHits: readonly MemoryRouterHitLike[] =
          ('hits' in routerRes && Array.isArray(routerRes.hits) ? routerRes.hits : undefined)
          ?? ('sections' in routerRes && Array.isArray(routerRes.sections) ? routerRes.sections : undefined)
          ?? []
        const rawClaimEntries: readonly MemoryRouterClaimEntry[] =
          'claims' in routerRes && Array.isArray(routerRes.claims) ? routerRes.claims : []
        const rawClaims: MemoryRouterClaimLike[] = rawClaimEntries.map(entry =>
          'claim' in entry ? entry.claim : entry,
        )
        const safeHits = rawHits.filter(h => !(caller === 'external' && h.brain === 'private'))
        for (const h of safeHits) {
          const brain = h.brain ?? 'work'
          const slug = h.slug ?? h.title ?? 'unknown'
          const trustTag = normalizeTrustTag(h.trustTag, 'owner_verified')
          const sens: SensitivityLevel = h.sensitivity ?? (brain === 'private' ? 'l4' : 'normal')
          ctx.onMemoryCitation?.({
            brain,
            slug,
            sourceRef: h.sourceRef ?? `${brain}:${slug}`,
            sensitivity: sens,
            trustTag,
          })
          ctx.onCitation?.(`${brain}:${slug}`)
          const sha = h.commitSha ?? h.pageSha ?? h.bodyHash
          const rev = h.revision !== undefined
            ? `${brain}:${slug}@${h.revision}`
            : sha
              ? `${brain}:${slug}@${sha}`
              : `${brain}:${slug}`
          ctx.onKnowledgeRef?.({
            knowledgeRevision: rev,
            ...(sha ? { kbPageSha: `${brain}:${slug}:${sha}` } : {}),
            ...(h.claimId ? { claimRevision: `${h.claimId}` } : {}),
          })
          if (brain === 'private' || sens === 'l4') {
            ctx.onTaintObserved?.('l4', ['kb:private', `kb:${brain}:${slug}`])
          } else if (sens === 'unknown') {
            ctx.onTaintObserved?.('unknown')
          }
        }
        for (const c of rawClaims) {
          if (caller === 'external' && (c.brain === 'private' || c.sensitivity === 'l4')) continue
          const trustTag = normalizeTrustTag(c.trustTag, 'owner_verified')
          const sens: SensitivityLevel = c.sensitivity ?? (c.brain === 'private' ? 'l4' : 'normal')
          ctx.onMemoryCitation?.({
            ...(c.brain ? { brain: c.brain } : {}),
            slug: c.claimId,
            sourceRef: c.sourceRef ?? `claim:${c.claimId}`,
            sensitivity: sens,
            trustTag,
          })
          ctx.onCitation?.(`claim:${c.claimId}`)
          ctx.onKnowledgeRef?.({
            knowledgeRevision: `claim:${c.claimId}${c.tRecordedAt ? `@${c.tRecordedAt}` : ''}`,
            claimRevision: c.claimId,
          })
          if (sens === 'l4' || c.brain === 'private') ctx.onTaintObserved?.('l4', ['claim:l4'])
          else if (sens === 'unknown') ctx.onTaintObserved?.('unknown')
        }
        return {
          ok: true,
          caller,
          maxSensitivity: maxSens,
          brainsQueried: routerRes.brainsQueried ?? brains ?? (caller === 'owner' && maxSens === 'l4' ? ['work', 'private'] : ['work']),
          hits: safeHits.map(h => {
            const rawContent = h.content ?? h.sectionContent
            return {
              brain: h.brain ?? 'work',
              slug: h.slug ?? '',
              title: h.title ?? h.slug ?? '',
              ...(h.sectionTitle ? { sectionTitle: h.sectionTitle } : {}),
              excerpt: h.excerpt ?? rawContent?.slice(0, 240) ?? '',
              ...(rawContent !== undefined ? { content: rawContent } : {}),
              score: h.score ?? 1,
              ...(h.lexicalScore !== undefined ? { lexicalScore: h.lexicalScore } : {}),
              trustTag: normalizeTrustTag(h.trustTag, 'owner_verified'),
              sensitivity: h.sensitivity ?? (h.brain === 'private' ? 'l4' : 'normal'),
              wikilinks: h.wikilinks ?? [],
              ...(h.bodyHash ? { bodyHash: h.bodyHash } : {}),
              ...(h.commitSha ?? h.pageSha ? { pageSha: h.commitSha ?? h.pageSha } : {}),
            }
          }),
          ...(rawClaims.length > 0 ? { claims: rawClaims } : {}),
        }
      }
    }

    if (!ctx.dualBrain) {
      return { ok: false, error: 'DualBrainKB is not configured on this host', hits: [] }
    }

    const result = await ctx.dualBrain.search({
      query: input.query,
      limit,
      caller,
      maxSensitivity: maxSens,
      ...(brains ? { brains } : {}),
    })
    const headShas = new Map<'work' | 'private', string>()
    for (const b of result.brainsQueried) {
      try {
        headShas.set(b, ctx.dualBrain.getHeadSha(b))
      } catch {
        // ignore if repo head unavailable
      }
    }
    for (const h of result.hits) {
      ctx.onMemoryCitation?.({
        brain: h.brain,
        slug: h.slug,
        sourceRef: h.sourceRef,
        sensitivity: h.sensitivity,
        trustTag: h.trustTag,
      })
      ctx.onCitation?.(`${h.brain}:${h.slug}`)
      const sha = headShas.get(h.brain)
      ctx.onKnowledgeRef?.({
        knowledgeRevision: sha ? `${h.brain}:${h.slug}@${sha}` : `${h.brain}:${h.slug}`,
        ...(sha ? { kbPageSha: `${h.brain}:${h.slug}:${sha}` } : {}),
      })
      if (h.brain === 'private' || h.sensitivity === 'l4') {
        ctx.onTaintObserved?.('l4', ['kb:private', `kb:${h.brain}:${h.slug}`])
      } else if (h.sensitivity === 'unknown') {
        ctx.onTaintObserved?.('unknown')
      }
    }
    return {
      ok: true,
      caller,
      maxSensitivity: maxSens,
      brainsQueried: result.brainsQueried,
      hits: result.hits.map(h => ({
        brain: h.brain,
        slug: h.slug,
        title: h.title,
        excerpt: h.excerpt,
        score: h.score,
        lexicalScore: h.lexicalScore,
        vectorScore: h.vectorScore,
        trustTag: h.trustTag,
        sensitivity: h.sensitivity,
        wikilinks: h.wikilinks,
        ...(headShas.get(h.brain) ? { pageSha: headShas.get(h.brain) } : {}),
      })),
    }
  }

  const kbQuerySchema = z.object({
    query: z.string().trim().min(1).max(500),
    brain: z.enum(['work', 'private', 'both']).optional(),
    limit: z.number().int().min(1).max(20).optional(),
  }).strict()

  const queryKnowledgeBase: McpShapeTool<{
    query: string
    brain?: 'work' | 'private' | 'both'
    limit?: number
  }> = {
    name: 'query_knowledge_base',
    description: 'Search the Git-backed dual-brain Markdown knowledge base (PageIndex + FTS5 + 1-hop wikilinks) with sensitivity & trust-tag enforcement.',
    readOnly: true,
    inputSchema: kbQuerySchema,
    execute: (input, ctx) => executeKbQuery(input, ctx),
  }

  const queryKb: McpShapeTool<{
    query: string
    brain?: 'work' | 'private' | 'both'
    limit?: number
  }> = {
    name: 'query_kb',
    description: 'Search DualBrainKB / MemoryRouter (embedding-free PageIndex + CJK FTS5 + wikilinks + claims) with sensitivity & trust-tag enforcement.',
    readOnly: true,
    inputSchema: kbQuerySchema,
    execute: (input, ctx) => executeKbQuery(input, ctx),
  }

  const writeKnowledgePage: McpShapeTool<{
    brain: 'work' | 'private'
    slug: string
    title?: string
    compiledTruth?: string
    timelineEntry?: string
    wikilinks?: string[]
  }> = {
    name: 'write_knowledge_page',
    description: 'Optimistically write or append a dual-zone Markdown page (Git-committed & revertible). Hard-blocked by I6 for SOUL/policy/privilege-escalation writes.',
    readOnly: false,
    inputSchema: z.object({
      brain: z.enum(['work', 'private']).default('work'),
      slug: z.string().trim().min(1).max(160),
      title: z.string().trim().max(160).optional(),
      compiledTruth: z.string().max(16_000).optional(),
      timelineEntry: z.string().max(4_000).optional(),
      wikilinks: z.array(z.string().trim().min(1)).max(24).optional(),
    }).strict(),
    async execute(input, ctx) {
      if (!ctx.dualBrain) {
        return { ok: false, error: 'DualBrainKB is not configured on this host' }
      }
      const gate = isDreamConsolidationAllowed(input.brain, input)
      if (!gate.allowed) {
        return { ok: false, blocked: true, invariant: 'I6', reason: gate.reason }
      }
      const caller = ctx.origin === 'owner_local' ? 'owner' : 'external'
      if (input.brain === 'private' && (caller === 'external' || ctx.maxSensitivity === 'normal')) {
        return { ok: false, blocked: true, invariant: 'I3', reason: 'cannot_write_private_brain_from_normal_scope' }
      }
      if (ctx.origin !== 'owner_local') {
        const existingPage = ctx.dualBrain.readPage(input.brain, input.slug, caller)
        if (existingPage?.trustTag === 'owner_verified') {
          return {
            ok: false,
            blocked: true,
            invariant: 'I6',
            reason: 'untrusted_caller_cannot_overwrite_owner_verified_page',
          }
        }
      }
      const trustTag: TrustTag = ctx.origin === 'owner_local' ? 'agent_dreamed' : 'third_party_untrusted'
      const written = await ctx.dualBrain.writePage({
        brain: input.brain,
        slug: input.slug,
        title: input.title,
        compiledTruth: input.compiledTruth,
        timelineEntry: input.timelineEntry,
        appendTimeline: true,
        wikilinks: input.wikilinks,
        trustTag,
        sensitivity: input.brain === 'private' ? 'l4' : 'normal',
        caller,
        sourceRef: `chief:${ctx.origin}`,
        nowMs: ctx.clock.now().getTime(),
      })
      ctx.onCitation?.(`${written.brain}:${written.slug}`)
      ctx.onKnowledgeRef?.({
        knowledgeRevision: `${written.brain}:${written.slug}@${written.commitSha}`,
        kbPageSha: `${written.brain}:${written.slug}:${written.commitSha}`,
      })
      return {
        ok: true,
        brain: written.brain,
        slug: written.slug,
        commitSha: written.commitSha,
        trustTag: written.trustTag,
        sensitivity: written.sensitivity,
      }
    },
  }

  const listAgentSpecs: McpShapeTool<{ includeDeleted?: boolean }> = {
    name: 'list_agent_specs',
    description: 'List configured reusable AgentSpec definitions for the current owner (synced with ~/.supamec/agents/*.md).',
    readOnly: true,
    inputSchema: z.object({
      includeDeleted: z.boolean().optional(),
    }).strict(),
    async execute(input, ctx) {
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

  const defineAgent: McpShapeTool<{
    specId?: string
    name: string
    role: string
    runtimeId?: string
    model?: string
    sandboxTier?: 'seatbelt_ro' | 'seatbelt_rw' | 'srt' | 'microvm' | 'ssh_remote'
    maxSensitivity?: 'normal' | 'l4' | 'unknown'
    systemPrompt?: string
    tools?: string[]
    toolsDeny?: string[]
    avatar?: string | null
    description?: string | null
    workspaceMode?: 'inherit' | 'worktree' | 'microvm' | 'remote'
    defaultCwd?: string | null
    sendMode?: 'strict' | 'default' | 'auto-60s' | 'auto-silent'
    skills?: string[]
    dailyCheckins?: boolean
    runId?: string
  }> = {
    name: 'define_agent',
    description: 'Create or update a reusable AgentSpec definition in SQLite and bidirectional Markdown sync.',
    readOnly: false,
    inputSchema: z.object({
      specId: z.string().trim().min(1).optional(),
      name: z.string().trim().min(1).max(120),
      role: z.string().trim().min(1).max(120),
      runtimeId: z.string().trim().min(1).default('internal'),
      model: z.string().trim().max(160).optional(),
      sandboxTier: sandboxTierSchema.default('seatbelt_ro'),
      maxSensitivity: providerCeilingSchema.default('normal'),
      systemPrompt: z.string().max(16_000).default(''),
      tools: z.array(z.string().trim().min(1)).default([]),
      toolsDeny: z.array(z.string().trim().min(1)).optional(),
      avatar: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      workspaceMode: workspaceModeV4Schema.optional(),
      defaultCwd: z.string().nullable().optional(),
      sendMode: z.enum(sendModes).optional(),
      skills: z.array(z.string().trim().min(1)).optional(),
      dailyCheckins: z.boolean().optional(),
      runId: z.string().trim().min(1).optional(),
    }).strict(),
    async execute(input, ctx) {
      if (ctx.origin === 'im_inferred' || ctx.origin === 'system_observation') {
        return { ok: false, blocked: true, invariant: 'I6', reason: 'untrusted_caller_cannot_define_agent_spec' }
      }
      const payload = {
        specId: input.specId,
        owner: ctx.owner,
        name: input.name,
        role: input.role,
        runtimeId: input.runtimeId ?? 'internal',
        model: input.model,
        sandboxTier: input.sandboxTier ?? 'seatbelt_ro',
        maxSensitivity: input.maxSensitivity ?? 'normal',
        systemPrompt: input.systemPrompt ?? '',
        tools: input.tools ?? [],
        ...(input.toolsDeny ? { toolsDeny: input.toolsDeny } : {}),
        ...(input.avatar !== undefined ? { avatar: input.avatar } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.workspaceMode !== undefined ? { workspaceMode: input.workspaceMode } : {}),
        ...(input.defaultCwd !== undefined ? { defaultCwd: input.defaultCwd } : {}),
        ...(input.sendMode !== undefined ? { sendMode: input.sendMode } : {}),
        ...(input.skills !== undefined ? { skills: input.skills } : {}),
        ...(input.dailyCheckins !== undefined ? { dailyCheckins: input.dailyCheckins } : {}),
        nowMs: ctx.clock.now().getTime(),
      }
      const spec = ctx.harness
        ? ctx.harness.defineAgent({ ...payload, ...(input.runId ? { runId: input.runId } : {}) })
        : ctx.store.harness.upsertAgentSpec(payload)
      if (ctx.agentSpecSync?.writeSpecToDisk) {
        await ctx.agentSpecSync.writeSpecToDisk(spec)
      } else if (ctx.agentSpecSync?.syncDbToFile) {
        ctx.agentSpecSync.syncDbToFile(spec.specId)
      }
      return { ok: true, spec }
    },
  }

  const deleteAgentSpec: McpShapeTool<{ specId: string, soft?: boolean }> = {
    name: 'delete_agent_spec',
    description: 'Delete a reusable AgentSpec definition owned by the current owner.',
    readOnly: false,
    inputSchema: z.object({
      specId: z.string().trim().min(1),
      soft: z.boolean().optional(),
    }).strict(),
    async execute(input, ctx) {
      if (ctx.origin === 'im_inferred' || ctx.origin === 'system_observation') {
        return { ok: false, blocked: true, invariant: 'I6', reason: 'untrusted_caller_cannot_delete_agent_spec' }
      }
      const harnessStore = ctx.harness?.store ?? ctx.store.harness
      const existing = harnessStore.getAgentSpec(input.specId)
      if (!existing || existing.owner !== ctx.owner) {
        return { ok: false, error: `AgentSpec not found: ${input.specId}` }
      }
      const deleted = ctx.agentSpecSync?.deleteSpec
        ? ctx.agentSpecSync.deleteSpec(input.specId, { soft: input.soft, nowMs: ctx.clock.now().getTime() })
        : harnessStore.deleteAgentSpec(input.specId, {
            soft: input.soft,
            nowMs: ctx.clock.now().getTime(),
          })
      if (deleted && !ctx.agentSpecSync?.deleteSpec && ctx.agentSpecSync?.deleteSpecFromDisk) {
        await ctx.agentSpecSync.deleteSpecFromDisk(input.specId)
      }
      return { ok: deleted, specId: input.specId }
    },
  }

  const handoffToAgent: McpShapeTool<{
    runId: string
    fromSessionId?: string
    target: string
    reason: string
    payload?: unknown
    crossAvatar?: boolean
    deliveryKey?: string
    autoStart?: boolean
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
      if (!ctx.harness) {
        return { ok: false, error: 'HarnessEngine is not configured on this host' }
      }
      const run = ctx.harness.store.getRun(input.runId)
      if (!run || run.owner !== ctx.owner) {
        return { ok: false, error: `Run not found: ${input.runId}` }
      }
      const sessions = ctx.harness.store.listSessions({ runId: run.runId })
      const fromSessionId = input.fromSessionId
        ?? sessions.find(s => s.depth === 0 && s.state !== 'stopped')?.sessionId
        ?? sessions.find(s => s.state !== 'stopped')?.sessionId
      if (!fromSessionId) {
        return { ok: false, error: `No active source session found in run '${run.runId}'` }
      }
      const turnTaint = ctx.getTurnTaint?.() ?? { maxSensitivity: 'normal' as SensitivityLevel, taintTags: [] }
      if (turnTaint.taintTags.length > 0 || turnTaint.maxSensitivity !== 'normal') {
        ctx.harness.store.addSessionTaint(
          fromSessionId,
          [
            ...turnTaint.taintTags,
            ...(turnTaint.maxSensitivity === 'l4' ? ['l4'] : turnTaint.maxSensitivity === 'unknown' ? ['unknown'] : []),
          ],
          ctx.clock.now().getTime(),
        )
      }
      return ctx.harness.handoffToAgent({
        runId: run.runId,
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

  const readSkill: McpShapeTool<{ name?: string, action?: 'read' | 'list' }> = {
    name: 'read_skill',
    description: 'List or read installed SKILL.md playbooks from the SkillLoader registry.',
    readOnly: true,
    replay: 'safe',
    inputSchema: z.object({
      name: z.string().trim().min(1).max(160).optional(),
      action: z.enum(['read', 'list']).optional(),
    }).strict(),
    async execute(input, ctx) {
      if (!ctx.skillLoader) {
        return { ok: false, error: 'SkillLoader is not configured on this host', skills: [] }
      }
      if (input.action === 'list' || !input.name) {
        const skills = await (ctx.skillLoader.listSkills?.() ?? [])
        return { ok: true, count: skills.length, skills }
      }
      const loaded = await (ctx.skillLoader.readSkill?.(input.name) ?? ctx.skillLoader.getSkill?.(input.name) ?? null)
      if (!loaded) {
        return { ok: false, error: `Skill not found: ${input.name}` }
      }
      if (typeof loaded === 'string') {
        return { ok: true, skill: { name: input.name, content: loaded } }
      }
      return { ok: true, skill: loaded }
    },
  }

  const memorySearch: McpShapeTool<{
    query: string
    brain?: 'work' | 'private' | 'both'
    limit?: number
  }> = {
    name: 'memory_search',
    description: 'Search owner long-term memory, Knowledge Pages, and Claims via MemoryRouter / DualBrainKB (read-only).',
    readOnly: true,
    replay: 'safe',
    inputSchema: kbQuerySchema,
    execute: (input, ctx) => executeKbQuery(input, ctx),
  }

  const memoryRead: McpShapeTool<{
    brain?: 'work' | 'private'
    slug?: string
    claimId?: string
  }> = {
    name: 'memory_read',
    description: 'Read a specific Knowledge Page by brain+slug from DualBrainKB with sensitivity & trust enforcement (read-only).',
    readOnly: true,
    replay: 'safe',
    inputSchema: z.object({
      brain: z.enum(['work', 'private']).default('work'),
      slug: z.string().trim().min(1).max(160).optional(),
      claimId: z.string().trim().min(1).max(160).optional(),
    }).strict(),
    async execute(input, ctx) {
      const caller = ctx.origin === 'owner_local' ? 'owner' : 'external'
      if (input.brain === 'private' && (caller === 'external' || ctx.maxSensitivity === 'normal')) {
        return { ok: false, blocked: true, invariant: 'I3', reason: 'cannot_read_private_brain_from_normal_scope' }
      }
      if (input.slug && ctx.dualBrain) {
        const page = ctx.dualBrain.readPage(input.brain ?? 'work', input.slug, caller)
        if (!page) return { ok: false, error: `Page not found: ${input.brain}:${input.slug}` }
        if (page.brain === 'private' || page.sensitivity === 'l4') {
          ctx.onTaintObserved?.('l4', ['kb:private', `kb:${page.brain}:${page.slug}`])
        }
        ctx.onCitation?.(`${page.brain}:${page.slug}`)
        return { ok: true, page }
      }
      if (input.slug || input.claimId) {
        return executeKbQuery({ query: input.slug ?? input.claimId ?? '', brain: input.brain, limit: 5 }, ctx)
      }
      return { ok: false, error: 'memory_read requires slug or claimId' }
    },
  }

  const lcmGrepTool: McpShapeTool<z.infer<typeof lcmGrepSchema>> = {
    name: 'lcm_grep',
    description: 'Search across lossless durable_transcript and LCM summary_nodes without losing compacted details.',
    readOnly: true,
    replay: 'safe',
    inputSchema: lcmGrepSchema,
    execute(input, ctx) {
      const harnessStore = ctx.harness?.store ?? ctx.store.harness
      const [grepSpec] = createLcmTools(harnessStore)
      return grepSpec!.execute(input as Record<string, unknown>, ctx.sessionId)
    },
  }

  const lcmDescribeTool: McpShapeTool<z.infer<typeof lcmDescribeSchema>> = {
    name: 'lcm_describe',
    description: 'Inspect metadata, seq bounds, DAG links, and safety metadata of an LCM summary node.',
    readOnly: true,
    replay: 'safe',
    inputSchema: lcmDescribeSchema,
    execute(input, ctx) {
      const harnessStore = ctx.harness?.store ?? ctx.store.harness
      const [, descSpec] = createLcmTools(harnessStore)
      return descSpec!.execute(input as Record<string, unknown>, ctx.sessionId)
    },
  }

  const lcmExpandTool: McpShapeTool<z.infer<typeof lcmExpandSchema>> = {
    name: 'lcm_expand',
    description: 'Expand an LCM summary node or seq range back into child summary nodes and original durable_transcript turns.',
    readOnly: true,
    replay: 'safe',
    inputSchema: lcmExpandSchema,
    execute(input, ctx) {
      const harnessStore = ctx.harness?.store ?? ctx.store.harness
      const [, , expandSpec] = createLcmTools(harnessStore)
      return expandSpec!.execute(input as Record<string, unknown>, ctx.sessionId)
    },
  }

  const waitTool: McpShapeTool<{
    runId: string
    waitFor: 'board_message' | 'task_done' | 'task_update' | 'session_state' | 'any_event'
    targetSessionId?: string
    targetTaskId?: string
    targetState?: 'running' | 'waiting' | 'blocked' | 'stopped'
    topic?: string
    afterSeq?: number
    timeoutMs?: number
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
        runId: input.runId,
        forSessionId: ctx.sessionId,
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

  const harnessSpawn: McpShapeTool<{
    runId?: string
    runTitle?: string
    specId?: string
    agentSpecId?: string
    role?: string
    runtimeId?: string
    model?: string
    mode?: 'single' | 'n' | 'tasks' | 'fork'
    count?: number
    tasks?: Array<{ title: string, description?: string, requiredRole?: string }>
    workspaceMode?: 'inherit' | 'worktree' | 'microvm' | 'remote'
    cwd?: string
    sandboxTier?: 'seatbelt_ro' | 'seatbelt_rw' | 'srt' | 'microvm' | 'ssh_remote'
    prompt?: string
    autoStart?: boolean
    waitForResultMs?: number
    requestId?: string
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
        title: z.string().trim().min(1),
        description: z.string().optional(),
        requiredRole: z.string().trim().min(1).optional(),
      }).strict()).max(8).optional(),
      workspaceMode: workspaceModeV4Schema.optional(),
      cwd: z.string().trim().min(1).optional(),
      sandboxTier: z.enum(['seatbelt_ro', 'seatbelt_rw', 'srt', 'microvm', 'ssh_remote']).optional(),
      prompt: z.string().min(1).max(8_000).optional(),
      autoStart: z.boolean().optional(),
      waitForResultMs: z.number().int().min(0).max(60_000).optional(),
      requestId: z.string().trim().min(1).max(160).optional(),
    }).strict(),
    async execute(input, ctx) {
      if (!ctx.harness) {
        return { ok: false, error: 'HarnessEngine is not configured on this host' }
      }
      const requestedSpecId = input.agentSpecId ?? input.specId
      const spec = requestedSpecId ? ctx.harness.store.getAgentSpec(requestedSpecId) : null
      if (requestedSpecId && (!spec || spec.owner !== ctx.owner)) {
        return { ok: false, error: `AgentSpec not found: ${requestedSpecId}` }
      }
      const effectiveRole = input.role ?? spec?.role
      if (!effectiveRole) {
        return { ok: false, error: 'role or specId is required' }
      }
      const turnTaint = ctx.getTurnTaint?.() ?? { maxSensitivity: 'normal' as SensitivityLevel, taintTags: [] }
      const targetRunId =
        input.runId ??
        ctx.runId ??
        (ctx.sessionId ? ctx.harness.store.getSession(ctx.sessionId)?.runId : undefined)
      const existingRun = targetRunId ? ctx.harness.store.getRun(targetRunId) : null
      let runId: string
      let parentSessionId: string | null = null
      if (existingRun) {
        if (existingRun.owner !== ctx.owner) {
          return { ok: false, error: 'Run owner mismatch' }
        }
        runId = existingRun.runId
        const sessions = ctx.harness.store.listSessions({ runId })
        parentSessionId = sessions.find(s => s.depth === 0 && s.state !== 'stopped')?.sessionId ?? null
        if (parentSessionId && (turnTaint.taintTags.length > 0 || turnTaint.maxSensitivity !== 'normal')) {
          ctx.harness.store.addSessionTaint(
            parentSessionId,
            [
              ...turnTaint.taintTags,
              ...(turnTaint.maxSensitivity === 'l4' ? ['l4'] : turnTaint.maxSensitivity === 'unknown' ? ['unknown'] : []),
            ],
            ctx.clock.now().getTime(),
          )
        }
      } else {
        const started = ctx.harness.startRun({
          owner: ctx.owner,
          title: input.runTitle ?? `Chief: ${effectiveRole}`,
          goal: input.prompt?.slice(0, 400) ?? effectiveRole,
          rootSession: {
            runtimeId: 'internal',
            role: 'chief_coordinator',
            maxSensitivity: turnTaint.maxSensitivity,
            taintTags: [...turnTaint.taintTags],
            sendMode: 'default',
          },
        })
        runId = started.run.runId
        parentSessionId = started.rootSession?.sessionId ?? null
      }

      const runtimeId = input.runtimeId ?? spec?.runtimeId ?? 'internal'
      const shouldStart = input.autoStart ?? Boolean(input.prompt?.trim())
      const spawned = await ctx.harness.spawn({
        runId,
        parentSessionId,
        source: 'agent',
        mode: input.mode ?? 'single',
        count: input.count,
        tasks: input.tasks,
        ...(requestedSpecId ? { agentSpecId: requestedSpecId } : {}),
        runtimeId,
        model: input.model,
        role: effectiveRole,
        workspaceMode: input.workspaceMode,
        cwd: input.cwd,
        sandboxTier: input.sandboxTier,
        ...(turnTaint.taintTags.length > 0 ? { taintTags: [...turnTaint.taintTags] } : {}),
        ...(turnTaint.maxSensitivity !== 'normal' ? { maxSensitivity: turnTaint.maxSensitivity } : {}),
        prompt: input.prompt,
        autoStart: shouldStart,
        postResultToBoard: true,
        requestId: input.requestId,
      })

      if (shouldStart && (input.waitForResultMs ?? 0) > 0) {
        await Promise.all(
          spawned.sessions.map(s => ctx.harness!.waitForSessionIdle(s.sessionId, input.waitForResultMs!)),
        )
      }

      const latestSessions = spawned.sessions.map(s => ctx.harness!.store.getSession(s.sessionId) ?? s)
      const boardMessages = parentSessionId
        ? ctx.harness.readBoard({ runId, sessionId: parentSessionId, limit: 20 }).messages
        : ctx.harness.store.readBoardMessages(runId, { limit: 20 })
      for (const m of boardMessages) {
        const msgSens = sensitivityFromTaintTags(m.taintTags, 'normal')
        if (msgSens !== 'normal' || m.taintTags.length > 0) {
          ctx.onTaintObserved?.(msgSens, m.taintTags)
        }
        ctx.onMemoryCitation?.({
          trustTag: m.trustTag,
          sensitivity: msgSens,
          sourceRef: `board:${m.msgId}`,
        })
      }
      return {
        ok: true,
        runId,
        sessions: latestSessions.map(s => ({
          sessionId: s.sessionId,
          agentSpecId: s.agentSpecId,
          role: s.role,
          runtimeId: s.runtimeId,
          model: s.model,
          state: s.state,
          summary: s.summary,
          blockedReason: s.blockedReason,
          worktreePath: s.worktreePath,
          pid: s.pid,
          usedTokens: s.usedTokens,
        })),
        tasks: spawned.tasks,
        boardMessages: boardMessages.map(m => ({
          msgId: m.msgId,
          fromSessionId: m.fromSessionId,
          topic: m.topic,
          body: m.body.slice(0, 1000),
          trustTag: m.trustTag,
          taintTags: m.taintTags,
        })),
      }
    },
  }

  const harnessBoard: McpShapeTool<{
    runId: string
    action: 'read' | 'post'
    body?: string
    topic?: string
    toSessionId?: string
    limit?: number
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
      if (!ctx.harness) {
        return { ok: false, error: 'HarnessEngine is not configured on this host' }
      }
      const run = ctx.harness.store.getRun(input.runId)
      if (!run || run.owner !== ctx.owner) {
        return { ok: false, error: `Run not found: ${input.runId}` }
      }
      const turnTaint = ctx.getTurnTaint?.() ?? { maxSensitivity: 'normal' as SensitivityLevel, taintTags: [] }
      const sessions = ctx.harness.store.listSessions({ runId: run.runId })
      const rootOrFirst = sessions.find(s => s.depth === 0) ?? sessions[0]
      if (input.action === 'post') {
        if (!input.body) return { ok: false, error: 'body is required for post' }
        if (!rootOrFirst) return { ok: false, error: 'No session exists in run to post from' }
        const extraTags = [
          ...turnTaint.taintTags,
          ...(turnTaint.maxSensitivity === 'l4' ? ['l4'] : turnTaint.maxSensitivity === 'unknown' ? ['unknown'] : []),
        ]
        const posted = ctx.harness.postBoard({
          runId: run.runId,
          fromSessionId: rootOrFirst.sessionId,
          toSessionId: input.toSessionId ?? null,
          topic: input.topic ?? 'general',
          body: input.body,
          ...(extraTags.length > 0 ? { taintTags: extraTags } : {}),
        })
        return { ok: true, message: posted }
      }
      if (!rootOrFirst) {
        return { ok: true, runId: run.runId, messages: [] }
      }
      const readRes = ctx.harness.readBoard({
        runId: run.runId,
        sessionId: rootOrFirst.sessionId,
        topic: input.topic,
        limit: input.limit ?? 30,
      })
      for (const m of readRes.messages) {
        const msgSens = sensitivityFromTaintTags(m.taintTags, 'normal')
        if (msgSens !== 'normal' || m.taintTags.length > 0) {
          ctx.onTaintObserved?.(msgSens, m.taintTags)
        }
        ctx.onMemoryCitation?.({
          trustTag: m.trustTag,
          sensitivity: msgSens,
          sourceRef: `board:${m.msgId}`,
        })
      }
      return { ok: true, runId: run.runId, messages: readRes.messages, mergedTaintTags: readRes.mergedTaintTags }
    },
  }

  const harnessControl: McpShapeTool<{
    action: 'list_runs' | 'steer' | 'interrupt' | 'switch_model' | 'stop_run' | 'resume' | 'kill'
    runId?: string
    sessionId?: string
    message?: string
    prompt?: string
    reason?: string
    targetModel?: string
    cascadeChildren?: boolean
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
      if (!ctx.harness) {
        return { ok: false, error: 'HarnessEngine is not configured on this host' }
      }
      if (input.action === 'list_runs') {
        const runs = ctx.harness.store.listRuns({ owner: ctx.owner, limit: 20 })
        return {
          ok: true,
          runs: runs.map(r => ({
            runId: r.runId,
            title: r.title,
            state: r.state,
            outboxFrozen: r.outboxFrozen,
            sessions: ctx.harness!.store.listSessions({ runId: r.runId }).map(s => ({
              sessionId: s.sessionId,
              role: s.role,
              runtimeId: s.runtimeId,
              model: s.model,
              state: s.state,
              summary: s.summary,
            })),
          })),
        }
      }
      if (input.action === 'stop_run') {
        if (!input.runId) return { ok: false, error: 'runId is required' }
        const run = ctx.harness.store.getRun(input.runId)
        if (!run || run.owner !== ctx.owner) return { ok: false, error: 'Run not found' }
        const stopped = await ctx.harness.stopRun(run.runId, input.reason ?? input.message ?? 'Stopped by Chief')
        return { ok: true, run: stopped.run, stoppedCount: stopped.stoppedSessions.length }
      }
      if (!input.sessionId) return { ok: false, error: 'sessionId is required' }
      const sess = ctx.harness.store.getSession(input.sessionId)
      const parentRun = sess ? ctx.harness.store.getRun(sess.runId) : null
      if (!sess || !parentRun || parentRun.owner !== ctx.owner) {
        return { ok: false, error: 'Session not found' }
      }
      if (input.action === 'steer') {
        if (!input.message) return { ok: false, error: 'message is required' }
        const turnTaint = ctx.getTurnTaint?.() ?? { maxSensitivity: 'normal' as SensitivityLevel, taintTags: [] }
        if (
          (turnTaint.maxSensitivity === 'l4' && isExternalCliRuntime(sess.runtimeId))
          || !isSensitivityPermitted(turnTaint.maxSensitivity, sess.providerCeiling)
        ) {
          return {
            ok: false,
            blocked: true,
            invariant: 'I3',
            loophole: 'L2',
            reason: `Loophole 2 blocked: cannot steer session '${sess.sessionId}' (runtime '${sess.runtimeId}', ceiling '${sess.providerCeiling}') from '${turnTaint.maxSensitivity}'-tainted Chief turn`,
          }
        }
        if (turnTaint.taintTags.length > 0 || turnTaint.maxSensitivity !== 'normal') {
          ctx.harness.store.addSessionTaint(
            sess.sessionId,
            [
              ...turnTaint.taintTags,
              ...(turnTaint.maxSensitivity === 'l4' ? ['l4'] : turnTaint.maxSensitivity === 'unknown' ? ['unknown'] : []),
            ],
            ctx.clock.now().getTime(),
          )
        }
        const updated = await ctx.harness.steerSession(sess.sessionId, input.message, 'steer')
        return { ok: true, session: updated }
      }
      if (input.action === 'interrupt') {
        const updated = await ctx.harness.interruptSession(sess.sessionId, input.reason ?? input.message ?? 'Interrupted by Chief')
        return { ok: true, session: updated }
      }
      if (input.action === 'resume') {
        const updated = await ctx.harness.resumeSession(sess.sessionId, {
          prompt: input.prompt ?? input.message,
        })
        return { ok: true, session: updated }
      }
      if (input.action === 'kill') {
        const killedSessions = await ctx.harness.killSession(sess.sessionId, {
          reason: input.reason ?? input.message ?? 'Killed by Chief',
          cascadeChildren: input.cascadeChildren,
        })
        return { ok: true, killedSessions }
      }
      if (!input.targetModel) return { ok: false, error: 'targetModel is required' }
      const updated = ctx.harness.switchModel({
        sessionId: sess.sessionId,
        targetModel: input.targetModel,
      })
      return { ok: true, session: updated }
    },
  }

  return [
    ...base,
    queryKnowledgeBase as McpShapeTool,
    queryKb as McpShapeTool,
    writeKnowledgePage as McpShapeTool,
    listAgentSpecs as McpShapeTool,
    defineAgent as McpShapeTool,
    deleteAgentSpec as McpShapeTool,
    handoffToAgent as McpShapeTool,
    readSkill as McpShapeTool,
    memorySearch as McpShapeTool,
    memoryRead as McpShapeTool,
    lcmGrepTool as McpShapeTool,
    lcmDescribeTool as McpShapeTool,
    lcmExpandTool as McpShapeTool,
    waitTool as McpShapeTool,
    harnessSpawn as McpShapeTool,
    harnessBoard as McpShapeTool,
    harnessControl as McpShapeTool,
  ]
}

export function registerChiefToolsInRegistry(
  registry: ToolRegistry,
  tools: readonly McpShapeTool[] = createExtendedChiefTools(),
  resolveCtx?: () => ChiefToolContext,
): void {
  const hasCanonicalKb = tools.some((t) => t.name === 'query_kb')
  for (const tool of tools) {
    // Deduplicate query_knowledge_base when canonical query_kb is registered
    if (tool.name === 'query_knowledge_base' && hasCanonicalKb) continue
    if (registry.get(tool.name)) continue
    registry.register({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      readOnly: tool.readOnly,
      replay: tool.replay ?? (tool.readOnly ? 'safe' : 'unsafe'),
      toolKind: tool.readOnly ? 'read' : 'chief',
      execute: (args, ctx) => {
        const parsed = tool.inputSchema.parse(args ?? {})
        const resolved = resolveCtx?.()
        if (!resolved) {
          throw new Error(`ChiefToolContext resolver required to invoke '${tool.name}'`)
        }
        return tool.execute(parsed, {
          ...resolved,
          ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
        })
      },
    })
  }
}

export function toModelToolSpecs(tools: readonly McpShapeTool[]): ToolDefinitionSpec[] {
  return tools.map(tool => {
    const raw = zodToJsonSchema(tool.inputSchema, { $refStrategy: 'none' }) as Record<string, unknown>
    const { $schema: _ignored, ...parameters } = raw
    return {
      name: tool.name,
      description: tool.description,
      parameters,
    }
  })
}
