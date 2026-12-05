import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import { freshnessOf, type Capabilities } from '../capabilities.ts'
import type { Clock } from '../clock.ts'
import { buildFunnelView } from '../derive/funnel.ts'
import { messageRefSchema, participantRefSchema, plainText, streamSchema, type Change, type Ref } from '../domain.ts'
import type { ToolDefinitionSpec } from '../model/aiu-gateway.ts'
import type { OutboundGate } from '../outbound/gate.ts'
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
  execute(input: I, ctx: ChiefToolContext): Promise<O> | O
}

export interface ChiefToolContext {
  readonly owner: string
  readonly store: Store
  readonly clock: Clock
  readonly origin: MemoryOrigin
  readonly ledger?: PersonalLedger
  readonly caps?: Capabilities
  readonly outboundGate?: OutboundGate
  readonly defaultProject?: string
  readonly grantVersion?: string
  /** Optional ceiling (`'normal'` blocks `l4`/`unknown` chats — ready for Phase 2 external harness MCP wrap). */
  readonly maxSensitivity?: SensitivityLevel
  readonly streamSensitivity?: (stream: Ref) => SensitivityLevel
  readonly excludedStreams?: () => readonly Ref[]
  readonly onCitation?: (ref: string) => void
  readonly onDraftCreated?: (idempotencyKey: string) => void
}

function isStreamAllowed(stream: Ref, ctx: ChiefToolContext): boolean {
  if (ctx.maxSensitivity !== 'normal') return true
  const level = ctx.streamSensitivity ? ctx.streamSensitivity(stream) : 'unknown'
  return level === 'normal'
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
  tier: z.enum(['all', 'L1', 'L2', 'L3', 'done_today', 'snoozed']).optional().describe('按分级过滤（默认 all）'),
  project: z.string().trim().min(1).optional().describe('可选：按项目名过滤'),
  limit: z.number().int().min(1).max(50).optional().describe('每级最多返回条数（默认 25）'),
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
      for (const r of rows) ctx.onCitation?.(r.id)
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
      for (const r of res.items) ctx.onCitation?.(r.id)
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
    description: '纯本地读取物化后的 L1/L2/L3 分级待办漏斗、今日已完成与已延后项（不触发实时外部请求）。只读。',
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
      const filterProject = <T extends { project?: string }>(items: readonly T[]) =>
        (input.project ? items.filter(i => i.project === input.project) : items).slice(0, cap)
      const summarizeFunnel = (items: typeof funnel.L1) =>
        filterProject(items).map(entry => {
          ctx.onCitation?.(entry.id)
          return {
            tier: entry.tier,
            kind: entry.kind,
            id: entry.id,
            title: entry.title,
            project: entry.project,
            category: entry.category,
            confidence: entry.confidence,
            urgency: entry.urgency,
            freshness: entry.freshness ?? 'UNVERIFIED',
            dueAt: entry.dueAt ?? null,
            reason: entry.reason ?? '',
            ...(entry.candidate?.entityKey ? { entityKey: entry.candidate.entityKey } : {}),
            ...(entry.candidate?.anchor ? { anchor: entry.candidate.anchor, stream: entry.candidate.stream } : {}),
            ...(entry.item?.entityKey ? { entityKey: entry.item.entityKey, direction: entry.item.direction } : {}),
          }
        })
      const mode = input.tier ?? 'all'
      return {
        asOf: now.toISOString(),
        counts: funnel.counts,
        ...(mode === 'all' || mode === 'L1' ? { L1: summarizeFunnel(funnel.L1) } : {}),
        ...(mode === 'all' || mode === 'L2' ? { L2: summarizeFunnel(funnel.L2) } : {}),
        ...(mode === 'all' || mode === 'L3' ? { L3: summarizeFunnel(funnel.L3) } : {}),
        ...(mode === 'all' || mode === 'done_today' ? {
          done_today: funnel.done_today.slice(0, cap).map(o => ({
            id: o.id,
            title: o.conclusion,
            category: o.category,
            entityKey: o.entityKey,
          })),
        } : {}),
        ...(mode === 'all' || mode === 'snoozed' ? {
          snoozed: funnel.snoozed.slice(0, cap).map(o => ({
            id: o.id,
            title: o.conclusion,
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
      const contextRev = ctx.store.superAgent.getContextRev(ctx.owner, input.entityKey)
      if (input.refresh && ctx.caps) {
        try {
          const live = await ctx.caps.entity(input.entityKey)
          if (live) {
            ctx.onCitation?.(input.entityKey)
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
        return {
          items: ctx.store.superAgent.listMemory(ctx.owner, {
            section: input.section as MemorySection | undefined,
            project: input.project,
          }),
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
        sourceRef: input.sourceRef,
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
      if (ctx.origin !== 'owner_local') {
        throw new OutboundError(403, 'p1_manual_only', '只有本人主动发起的会话允许创建外发草稿')
      }
      const scopeKey = input.contextScopeKey ?? input.target
      const contextRev = ctx.store.superAgent.getContextRev(ctx.owner, scopeKey)
      const op = input.replyTo
        ? { kind: 'reply' as const, target: input.replyTo, text: input.text }
        : { kind: 'send' as const, text: input.text }
      const intent = ctx.outboundGate.createDraft({
        owner: ctx.owner,
        initiatedBy: 'owner',
        project: input.project ?? ctx.defaultProject ?? 'default',
        sourceRef: input.sourceRef,
        target: input.target,
        targetKind: input.targetKind,
        op,
        knowledgeRevisions: [],
        audience: input.audience,
        grantVersion: ctx.grantVersion ?? 'local-v1',
        provenance: [{
          kind: 'conversation',
          ref: input.target,
          sensitivity: ctx.streamSensitivity ? ctx.streamSensitivity(input.target) : 'normal',
        }],
        actionKind: input.actionKind ?? 'message',
        contextScopeKey: scopeKey,
        contextRev,
        ...(input.ownerHasSentToTarget !== undefined ? { ownerHasSentToTarget: input.ownerHasSentToTarget } : {}),
        ...(input.ownerHasPostedInTarget !== undefined ? { ownerHasPostedInTarget: input.ownerHasPostedInTarget } : {}),
      })
      ctx.onDraftCreated?.(intent.idempotencyKey)
      return {
        ok: true,
        idempotencyKey: intent.idempotencyKey,
        state: intent.state,
        requiresApproval: true,
        sent: false,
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
