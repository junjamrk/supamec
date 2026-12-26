import { sessionMemory } from '../../sessions/memory.ts'
import { z } from 'zod'
import { messageRefSchema, participantRefSchema, plainText, streamSchema, type Change, type Ref } from '../../domain.ts'
import {
  resolveDraftRuleProvenance,
  type AppliedRuleSnapshot,
} from '../../knowledge/evolution/causal-attribution.ts'
import { resolveSessionBackedStreams } from '../../knowledge/fixed-context-data.ts'
import { isPrivateMemoryScope, TRUST_TAGS } from '../../knowledge/trust.ts'
import type { OutboundGate } from '../../outbound/gate.ts'
import { UnifiedMatterLedger } from '../../personal/matters.ts'
import type { Store } from '../../storage/store.ts'
import type { ChiefToolContext, McpShapeTool, SensitivityLevel } from '../tools.ts'

export function resolveChiefReadCaller(ctx: ChiefToolContext): 'owner' | 'external' {
  if (ctx.origin === 'owner_local') return 'owner'
  if (ctx.origin === 'system_observation' && ctx.firstPartyModel === true) return 'owner'
  return 'external'
}

export function toolMemory(ctx: ChiefToolContext) {
  const access = ctx.sessionId ? sessionMemory(ctx.store.harness, ctx) : undefined
  if (access === null) return null
  const caller = resolveChiefReadCaller(ctx)
  const maxSens = caller === 'external' || access?.allowPrivate === false ? 'normal' : (ctx.maxSensitivity ?? 'l4')
  return { ...access, caller, maxSens }
}

export function isSensitivityAllowed(level: SensitivityLevel, maxSensitivity?: SensitivityLevel): boolean {
  if (!maxSensitivity || maxSensitivity === 'l4') return true
  if (maxSensitivity === 'unknown') return level !== 'l4'
  return level === 'normal'
}

export function isStreamAllowed(stream: Ref | string, ctx: ChiefToolContext): boolean {
  if (!ctx.maxSensitivity || ctx.maxSensitivity === 'l4') return true
  const level = ctx.streamSensitivity ? ctx.streamSensitivity(stream as Ref) : 'unknown'
  return isSensitivityAllowed(level, ctx.maxSensitivity)
}

/** The same words whether or not something matched: a count would let an agent probe chats it may not read. */
export function chatsLeftOut(ctx: ChiefToolContext): { note?: string } {
  return !ctx.maxSensitivity || ctx.maxSensitivity === 'l4' ? {} : {
    note: 'Chats you may not read are always left out: those of a source the owner keeps on this Mac, and every private chat until the owner enables this agent to read chats. Finding nothing does not mean there are no messages; say so.',
  }
}

export function isEntityAllowed(entityKey: string, ctx: ChiefToolContext): boolean {
  if (!ctx.maxSensitivity || ctx.maxSensitivity === 'l4') return true
  if (ctx.entitySensitivity) {
    const level = ctx.entitySensitivity(entityKey)
    if (!isSensitivityAllowed(level, ctx.maxSensitivity)) return false
  }
  if (/(?:^|[:/_-])l4(?:$|[:/_-])|private[-_]brain/iu.test(entityKey)) {
    return false
  }
  const observeHits = ctx.store.funnel.listObserve(ctx.owner, { limit: 500 })
  for (const row of observeHits) {
    if (row.entityKey !== entityKey) continue
    if (row.sensitivityBlocked || !isSensitivityAllowed(row.sensitivity, ctx.maxSensitivity)) return false
    if (row.stream && !isStreamAllowed(row.stream, ctx)) return false
  }
  const candidateHits = ctx.store.funnel.listCandidates(ctx.owner, { limit: 2000 })
  for (const cand of candidateHits) {
    if (cand.entityKey !== entityKey) continue
    if (cand.stream && !isStreamAllowed(cand.stream, ctx)) return false
  }
  for (const matter of new UnifiedMatterLedger(ctx.store.rawDb).listMatters(ctx.owner, { entityRef: entityKey })) {
    // A source's own session key is no chat. It counts only when the owner keeps that source on this Mac.
    if (resolveSessionBackedStreams(ctx.store, ctx.owner, matter.sessionIds)
      .some(s => s.startsWith('ref:') ? !isStreamAllowed(s, ctx) : ctx.streamSensitivity?.(s as Ref) === 'l4')) return false
  }
  if (!ctx.entitySensitivity) {
    const level = ctx.streamSensitivity ? ctx.streamSensitivity(entityKey as Ref) : 'unknown'
    if (!isSensitivityAllowed(level, ctx.maxSensitivity)) return false
  }
  return true
}

export function isMemoryRecordAllowed(
  record: { project: string; key: string; sourceRef: string; sensitivity?: SensitivityLevel },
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

export function scrubLegacyTierTokens(text: string): string {
  return text
    .replace(/（默认归入\s*L[0-3]\s*待核）/gu, '（简报待核）')
    .replace(/\b[LT][0-3]\b/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export function resolveAuthorName(row: Change, store: Store): string | undefined {
  const fromDir = store.participantName(row.author)
  if (fromDir) return fromDir
  if (row.raw && typeof row.raw === 'object' && !Array.isArray(row.raw)) {
    const raw = row.raw as Record<string, unknown>
    const candidate = raw.sender_name ?? raw.senderName ?? raw.author_name ?? raw.authorName
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  return undefined
}

export function compactMessage(row: Change, store: Store, maxChars = 400) {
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

export const searchEventsSchema = z.object({
  query: z.string().trim().min(1).max(120).describe('关键词（支持 1–2 字中文及 3+ 字符全文检索）'),
  stream: streamSchema.optional().describe('可选：限定会话 ref'),
  author: participantRefSchema.optional().describe('可选：限定发送者 ref'),
  since: z.string().optional().describe('可选：起始 ISO 时间'),
  until: z.string().optional().describe('可选：结束 ISO 时间'),
  limit: z.number().int().min(1).max(20).optional().describe('最多返回条数（默认 10，最大 20）'),
}).strict()

export const getThreadSchema = z.object({
  stream: streamSchema.describe('会话 ref'),
  anchor: messageRefSchema.describe('锚点消息 ref'),
  radius: z.number().int().min(0).max(20).optional().describe('前后各取多少条上下文（默认 6，最大 20）'),
}).strict()

export const listObligationsSchema = z.object({
  disposition: z.enum(['all', 'interrupt', 'pending_me', 'waiting_other', 'brief', 'done_today', 'snoozed']).optional().describe('按语义处置过滤（默认 all）'),
  project: z.string().trim().min(1).optional().describe('可选：按项目名过滤'),
  limit: z.number().int().min(1).max(50).optional().describe('每类最多返回条数（默认 25）'),
}).strict()

export const getEntityStatusSchema = z.object({
  entityKey: z.string().trim().min(1).max(256).describe('业务实体 ref（如审批单/MR/工单/安全风险/chat entity）'),
  refresh: z.boolean().optional().describe('仅在缓存过期且确实需要最新状态时设 true 触发单飞刷新（默认 false）'),
}).strict()

export const manageMemorySchema = z.object({
  action: z.enum(['list', 'write', 'undo']).describe('list 查询；write 写入（非本人来源写入当前助手的笔记）；undo 撤销上次修改'),
  section: z.enum(['user', 'soul', 'memory', 'fact']).optional().describe('记忆分区（write 必填）'),
  project: z.string().trim().min(1).max(120).optional().describe('项目作用域（默认 global）'),
  key: z.string().trim().min(1).max(120).optional().describe('键名（write 必填）'),
  value: z.string().trim().min(1).max(2000).optional().describe('内容（write 必填）'),
  reason: z.string().trim().max(300).optional().describe('原因说明'),
  sourceRef: z.string().trim().max(256).optional().describe('来源证据 ref'),
  about: z.string().trim().min(1).max(120).optional().describe('这件事说的是谁：主人本人填 owner，其他人填主人说的名字。主人在本轮说到某人的事时必填'),
  quote: z.string().trim().min(1).max(500).optional().describe('主人本轮消息里说这件事的原话，逐字照抄（填了 about 时必填）'),
  until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).optional().describe('这件事最后有效的那天，YYYY-MM-DD；长期有效则不填'),
  tellable: z.boolean().optional().describe('主人能否当面对这个人提起而不泄露看法、秘密或别人说的话；拿不准填 false'),
  memoryId: z.string().trim().min(1).max(128).optional().describe('记忆 ID（undo 必填）'),
}).strict()

export const createDraftSchema = z.object({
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

export function withExplicitDraftRuleSnapshots(ctx: ChiefToolContext, rawInput: unknown): ChiefToolContext {
  const gate = ctx.outboundGate
  if (!gate) return ctx
  const inputObj = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const target = typeof inputObj.target === 'string' ? inputObj.target : undefined
  const contextScopeKey = typeof inputObj.contextScopeKey === 'string' ? inputObj.contextScopeKey : undefined
  const draftText = typeof inputObj.text === 'string' ? inputObj.text : undefined
  const project = typeof inputObj.project === 'string' ? inputObj.project : ctx.defaultProject
  const evo =
    ctx.evolutionService
    ?? ctx.store?.context?.services?.evolutionService
    ?? gate.getEvolutionService()
  const caller = resolveChiefReadCaller(ctx)
  const allowPrivate = caller === 'owner' && ctx.maxSensitivity !== 'normal'
  const allowDisclosure = caller !== 'external'
  const appliedRules: AppliedRuleSnapshot[] = resolveDraftRuleProvenance({
    injectedRules: ctx.injectedEvolutionRules,
    initiatedBy: 'agent',
    evolutionService: evo,
    owner: ctx.owner,
    defaultScopeKey: contextScopeKey ?? target,
    draftText,
    scopes: [
      contextScopeKey,
      target,
      project ? `project:${project}` : undefined,
      project,
      ctx.workspaceRoot ? `repo:${ctx.workspaceRoot}` : undefined,
      ...(ctx.appliesTo ?? []),
    ],
    filterRule: (rule) => {
      if (isPrivateMemoryScope(rule.scopeKey)) return allowPrivate
      return allowDisclosure || rule.sourceKind !== 'disclosure_rule'
    },
  })
  const wrappedGate = new Proxy(gate, {
    get(targetGate, prop) {
      if (prop === 'createDraft') {
        return (payload: Parameters<OutboundGate['createDraft']>[0]) =>
          targetGate.createDraft(payload.appliedRules !== undefined ? payload : { ...payload, appliedRules })
      }
      if (prop === 'createDraftAsync') {
        return (payload: Parameters<OutboundGate['createDraftAsync']>[0]) =>
          targetGate.createDraftAsync(payload.appliedRules !== undefined ? payload : { ...payload, appliedRules })
      }
      const val = Reflect.get(targetGate, prop, targetGate)
      return typeof val === 'function' ? val.bind(targetGate) : val
    },
  })
  return { ...ctx, outboundGate: wrappedGate }
}

export function wrapDeskToolsWithExplicitRuleProvenance(tools: readonly McpShapeTool[]): readonly McpShapeTool[] {
  return tools.map((tool) =>
    tool.name === 'create_draft'
      ? {
          ...tool,
          execute: (input, ctx) => tool.execute(input, withExplicitDraftRuleSnapshots(ctx, input)),
        }
      : tool,
  )
}
