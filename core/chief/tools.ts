import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import { freshnessOf, type Capabilities } from '../capabilities.ts'
import type { Clock } from '../clock.ts'
import { buildFunnelView } from '../derive/funnel.ts'
import { messageRefSchema, participantRefSchema, plainText, streamSchema, type Change, type Ref } from '../domain.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import type { DreamEngine } from '../knowledge/dream.ts'
import { isDreamConsolidationAllowed } from '../knowledge/dream.ts'
import type { HarnessEngine } from '../harness/engine.ts'
import {
  isExternalCliRuntime,
  isSensitivityPermitted,
  sensitivityFromTaintTags,
  type ToolReplayPolicy,
} from '../harness/schema.ts'
import type { HarnessToolset } from '../harness/tools.ts'
import {
  extractMemoryTrustTags,
  TRUST_TAGS,
  type MemoryCitation,
  type MemoryCitationLike,
  type TrustTag,
} from '../knowledge/trust.ts'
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
  /** Crash-recovery replay policy (`'safe'` auto-replays, default `'unsafe'` reports interruption). */
  readonly replay?: ToolReplayPolicy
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
  readonly entitySensitivity?: (entityKey: string) => SensitivityLevel
  readonly excludedStreams?: () => readonly Ref[]
  readonly dualBrain?: DualBrainKB
  readonly dreamEngine?: DreamEngine
  readonly harness?: HarnessEngine
  readonly harnessTools?: HarnessToolset
  readonly memoryCitations?: readonly MemoryCitationLike[]
  readonly onMemoryCitation?: (citation: MemoryCitation) => void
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
      if (ctx.dualBrain) {
        const refMatch = /^(?:kb:)?(work|private):([^\s]+)$/u.exec(input.sourceRef.trim())
        if (refMatch) {
          const brain = refMatch[1] as 'work' | 'private'
          const slug = refMatch[2]!
          const caller = ctx.origin === 'owner_local' && ctx.maxSensitivity === 'l4' ? 'owner' : 'external'
          if (!(caller === 'external' && brain === 'private')) {
            const page = ctx.dualBrain.readPage(brain, slug, caller)
            if (page) {
              collectedTrustTags.add(page.trustTag)
            }
          }
        }
      }
      const memoryTrustTags = [...collectedTrustTags].sort()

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
          sensitivity: targetSensitivity,
        }],
        actionKind: input.actionKind ?? 'message',
        contextScopeKey: scopeKey,
        contextRev,
        contactRef: input.target,
        category: 'general',
        ...(memoryTrustTags.length > 0 ? { memoryTrustTags } : {}),
        ...(isAgentOrigin ? { isChildSession: true, requestedSendMode: 'default' as const } : {}),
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
        origin: ctx.origin,
        sendMode: intent.sendMode ?? 'default',
        ...(memoryTrustTags.length > 0 ? { memoryTrustTags } : {}),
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

  const queryKnowledgeBase: McpShapeTool<{
    query: string
    brain?: 'work' | 'private' | 'both'
    limit?: number
  }> = {
    name: 'query_knowledge_base',
    description: 'Search the Git-backed dual-brain Markdown knowledge base (FTS5 + local neural embedding + 1-hop wikilinks) with sensitivity & trust-tag enforcement.',
    readOnly: true,
    inputSchema: z.object({
      query: z.string().trim().min(1).max(500),
      brain: z.enum(['work', 'private', 'both']).optional(),
      limit: z.number().int().min(1).max(20).optional(),
    }).strict(),
    async execute(input, ctx) {
      if (!ctx.dualBrain) {
        return { ok: false, error: 'DualBrainKB is not configured on this host', hits: [] }
      }
      const caller = ctx.origin === 'owner_local' ? 'owner' : 'external'
      const maxSens: SensitivityLevel = caller === 'external'
        ? 'normal'
        : (ctx.maxSensitivity ?? 'l4')
      const brains: Array<'work' | 'private'> | undefined =
        input.brain === 'work' ? ['work']
        : input.brain === 'private' ? (caller === 'owner' && maxSens !== 'normal' ? ['private'] : ['work'])
        : undefined
      const result = await ctx.dualBrain.search({
        query: input.query,
        limit: input.limit ?? 6,
        caller,
        maxSensitivity: maxSens,
        ...(brains ? { brains } : {}),
      })
      for (const h of result.hits) {
        ctx.onMemoryCitation?.({
          brain: h.brain,
          slug: h.slug,
          sourceRef: h.sourceRef,
          sensitivity: h.sensitivity,
          trustTag: h.trustTag,
        })
        ctx.onCitation?.(`${h.brain}:${h.slug}`)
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
        })),
      }
    },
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

  const harnessSpawn: McpShapeTool<{
    runId?: string
    runTitle?: string
    role: string
    runtimeId?: string
    model?: string
    mode?: 'single' | 'n' | 'tasks' | 'fork'
    count?: number
    tasks?: Array<{ title: string, description?: string, requiredRole?: string }>
    workspaceMode?: 'inherit' | 'worktree' | 'remote'
    cwd?: string
    sandboxTier?: 'seatbelt_ro' | 'seatbelt_rw' | 'srt' | 'microvm' | 'ssh_remote'
    prompt?: string
    autoStart?: boolean
    waitForResultMs?: number
    requestId?: string
  }> = {
    name: 'harness_spawn',
    description: 'Dynamically create (or reuse) a Harness run and spawn 1 or more subagent sessions (internal pi-agent-core, codex, claude, acp, pty) with I1-I7 guardrails.',
    readOnly: false,
    inputSchema: z.object({
      runId: z.string().trim().min(1).optional(),
      runTitle: z.string().trim().min(1).max(200).optional(),
      role: z.string().trim().min(1).max(120),
      runtimeId: z.string().trim().min(1).optional(),
      model: z.string().trim().max(160).optional(),
      mode: z.enum(['single', 'n', 'tasks', 'fork']).default('single'),
      count: z.number().int().min(1).max(8).optional(),
      tasks: z.array(z.object({
        title: z.string().trim().min(1),
        description: z.string().optional(),
        requiredRole: z.string().trim().min(1).optional(),
      }).strict()).max(8).optional(),
      workspaceMode: z.enum(['inherit', 'worktree', 'remote']).default('inherit'),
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
      const turnTaint = ctx.getTurnTaint?.() ?? { maxSensitivity: 'normal' as SensitivityLevel, taintTags: [] }
      const existingRun = input.runId ? ctx.harness.store.getRun(input.runId) : null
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
          title: input.runTitle ?? `Chief: ${input.role}`,
          goal: input.prompt?.slice(0, 400) ?? input.role,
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

      const runtimeId = input.runtimeId ?? 'internal'
      const shouldStart = input.autoStart ?? Boolean(input.prompt?.trim())
      const spawned = await ctx.harness.spawn({
        runId,
        parentSessionId,
        source: 'agent',
        mode: input.mode ?? 'single',
        count: input.count,
        tasks: input.tasks,
        runtimeId,
        model: input.model,
        role: input.role,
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
    action: 'list_runs' | 'steer' | 'interrupt' | 'switch_model' | 'stop_run'
    runId?: string
    sessionId?: string
    message?: string
    targetModel?: string
  }> = {
    name: 'harness_control',
    description: 'Inspect active Harness runs/sessions, steer or interrupt a worker, hot-switch model (I3 taint-checked), or trigger cascade Stop.',
    readOnly: false,
    inputSchema: z.object({
      action: z.enum(['list_runs', 'steer', 'interrupt', 'switch_model', 'stop_run']),
      runId: z.string().trim().min(1).optional(),
      sessionId: z.string().trim().min(1).optional(),
      message: z.string().trim().min(1).max(4_000).optional(),
      targetModel: z.string().trim().min(1).max(160).optional(),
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
        const stopped = await ctx.harness.stopRun(run.runId, input.message ?? 'Stopped by Chief')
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
        const updated = await ctx.harness.interruptSession(sess.sessionId, input.message ?? 'Interrupted by Chief')
        return { ok: true, session: updated }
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
    writeKnowledgePage as McpShapeTool,
    harnessSpawn as McpShapeTool,
    harnessBoard as McpShapeTool,
    harnessControl as McpShapeTool,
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
