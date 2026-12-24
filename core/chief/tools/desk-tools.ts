import { z } from 'zod'
import { freshnessOf } from '../../capabilities.ts'
import { buildFunnelView } from '../../derive/funnel.ts'
import type { Ref } from '../../domain.ts'
import { rememberTold } from '../../knowledge/told-facts.ts'
import { NoteRefusedError } from '../../knowledge/assistant-notes.ts'
import { inspectClueFramesAndReadiness } from '../../knowledge/fixed-context-data.ts'
import { DocumentConversionError } from '../../knowledge/ingest/document.ts'
import { MemfsPreCommitError } from '../../knowledge/memfs-guards.ts'
import { inferMemorySensitivity } from '../../knowledge/memory/signals.ts'
import { isSafeProfileField } from '../../knowledge/owner-profile.ts'
import { extractMemoryTrustTags, isPrivateMemoryScope, type BrainKind, type MemoryCitation, type TrustTag } from '../../knowledge/trust.ts'
import type { CreateDraftInput } from '../../outbound/gate.ts'
import { OutboundError, type ProvenanceItem } from '../../outbound/intents.ts'
import type { MemorySection } from '../../storage/owner-memory.ts'
import type { ChiefToolContext, McpShapeTool, SensitivityLevel } from '../tools.ts'
import {
  chatsLeftOut,
  compactMessage,
  createDraftSchema,
  getEntityStatusSchema,
  getThreadSchema,
  isEntityAllowed,
  isMemoryRecordAllowed,
  isSensitivityAllowed,
  isStreamAllowed,
  listObligationsSchema,
  manageMemorySchema,
  toolMemory,
  resolveChiefReadCaller,
  scrubLegacyTierTokens,
  searchEventsSchema,
} from './desk-helpers.ts'

export {
  isEntityAllowed,
  isMemoryRecordAllowed,
  isSensitivityAllowed,
  isStreamAllowed,
  resolveChiefReadCaller,
}

type MemoryFields = {
  project: string
  key: string
  value: unknown
  section?: MemorySection
  sourceRef?: string
  brain?: BrainKind
  sensitivity?: SensitivityLevel
}

function workMemoryForUndo({ store, owner }: ChiefToolContext, id: string): MemoryFields | null {
  if (!store.ownerMemory.isOwnerMemoryWritesRetired()) return store.ownerMemory.getMemory(owner, id)
  if (!id.startsWith('clm_')) return null
  const claim = store.claims.getClaim(owner, id)
  return claim && { ...claim, project: claim.subjectId, key: claim.qualifier || claim.predicate }
}

export function createDeskChiefTools(): readonly McpShapeTool[] {
  const searchEvents: McpShapeTool<z.infer<typeof searchEventsSchema>> = {
    name: 'search_events',
    description: '在本地归档消息中检索历史证据（支持 1–2 字中文 LIKE 回退和 3+ 字符全文索引）。只读。',
    inputSchema: searchEventsSchema,
    readOnly: true,
    execute(input, ctx) {
      if (input.stream && !isStreamAllowed(input.stream, ctx)) {
        return { blocked: true, reason: 'sensitivity_restricted', items: [], ...chatsLeftOut(ctx) }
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
      return { count: rows.length, items: rows.map(r => compactMessage(r, ctx.store)), ...chatsLeftOut(ctx) }
    },
  }

  const getThread: McpShapeTool<z.infer<typeof getThreadSchema>> = {
    name: 'get_thread',
    description: '读取指定会话中某条锚点消息前后的原始上下文窗口（已过滤撤回消息）。只读。',
    inputSchema: getThreadSchema,
    readOnly: true,
    execute(input, ctx) {
      if (!isStreamAllowed(input.stream, ctx)) {
        return { blocked: true, reason: 'sensitivity_restricted', items: [], ...chatsLeftOut(ctx) }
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
        contextRev: ctx.store.funnel.getContextRev(ctx.owner, res.stream),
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
            const cands = ctx.store.funnel.listCandidates(ctx.owner)
            const stats = ctx.store.funnel.observeStats(ctx.owner)
            return buildFunnelView(obs, cands, now.getTime(), stats.sensitivityBlocked, ctx.store.context.packRegistry.allUrgentCategories())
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
        if (streams.size === 0 && !entityKey) { sensitivityFiltered += 1; return false }
        for (const s of streams) {
          if (!isStreamAllowed(s, ctx)) { sensitivityFiltered += 1; return false }
        }
        if (entityKey && !isEntityAllowed(entityKey, ctx)) { sensitivityFiltered += 1; return false }
        return true
      }

      const isObligationAllowed = (ob: (typeof funnel.done_today)[number]): boolean => {
        if (!ctx.maxSensitivity || ctx.maxSensitivity === 'l4') return true
        if (ob.streams.length === 0 && !ob.entityKey) { sensitivityFiltered += 1; return false }
        if (ob.streams.some(s => !isStreamAllowed(s, ctx))) { sensitivityFiltered += 1; return false }
        if (ob.entityKey && !isEntityAllowed(ob.entityKey, ctx)) { sensitivityFiltered += 1; return false }
        return true
      }

      const interruptAll = funnel.dispositions.interrupt.filter(isFunnelEntryAllowed)
      const ledgerAllowed = funnel.dispositions.ledger.filter(isFunnelEntryAllowed)
      const pendingMeAll = ledgerAllowed.filter(e => e.item?.state !== 'waiting_other' && e.item?.direction !== 'owed_by_other')
      const waitingOtherAll = ledgerAllowed.filter(e => e.item?.state === 'waiting_other' || e.item?.direction === 'owed_by_other')
      const briefAll = funnel.dispositions.brief.filter(isFunnelEntryAllowed)
      const doneTodayAll = funnel.done_today.filter(isObligationAllowed)
      const snoozedAll = funnel.snoozed.filter(isObligationAllowed)

      const filterProject = <T extends { project?: string }>(items: readonly T[]) =>
        (input.project ? items.filter(i => i.project === input.project) : items).slice(0, cap)

      const clueAccess = {
        caller: resolveChiefReadCaller(ctx),
        maxSensitivity: ctx.maxSensitivity ?? (resolveChiefReadCaller(ctx) === 'external' ? 'normal' : 'l4'),
        streamSensitivity: ctx.streamSensitivity,
        entitySensitivity: ctx.entitySensitivity,
        excludedStreams: ctx.excludedStreams,
        onTaintObserved: ctx.onTaintObserved,
      } as const
      const clueInspection = inspectClueFramesAndReadiness(ctx.store, ctx.owner, now, clueAccess)
      const clueByCardId = new Map(clueInspection.cards.map(c => [c.matterId, c]))

      const summarizeFunnel = (
        items: typeof funnel.L1,
        semanticDisposition: 'interrupt' | 'pending_me' | 'waiting_other' | 'brief',
      ) =>
        filterProject(items).map(entry => {
          ctx.onCitation?.(entry.id)
          if (ctx.streamSensitivity) {
            const streams = [entry.stream, entry.candidate?.stream, ...(entry.item?.streams ?? [])]
              .filter((s): s is Ref => typeof s === 'string' && s.startsWith('ref:'))
            for (const s of streams) {
              const sens = ctx.streamSensitivity(s)
              if (sens !== 'normal') ctx.onTaintObserved?.(sens, [`stream:${s}`])
            }
          }
          const clueMeta = clueByCardId.get(entry.id)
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
            clueFrameId: clueMeta?.clueFrameId ?? null,
            canStart: clueMeta ? clueMeta.readiness.canStart : true,
            ...(clueMeta?.readiness.pausedBecause ? { pausedBecause: clueMeta.readiness.pausedBecause } : {}),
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
        clueFrames: clueInspection.clueFrames,
        lines: clueInspection.lines,
        ...(mode === 'all' || mode === 'interrupt' ? { interrupt: summarizeFunnel(interruptAll, 'interrupt') } : {}),
        ...(mode === 'all' || mode === 'pending_me' ? { pending_me: summarizeFunnel(pendingMeAll, 'pending_me') } : {}),
        ...(mode === 'all' || mode === 'waiting_other' ? { waiting_other: summarizeFunnel(waitingOtherAll, 'waiting_other') } : {}),
        ...(mode === 'all' || mode === 'brief' ? { brief: summarizeFunnel(briefAll, 'brief') } : {}),
        ...(mode === 'all' || mode === 'done_today'
          ? { done_today: doneTodayAll.slice(0, cap).map(o => ({ id: o.id, title: scrubLegacyTierTokens(o.conclusion), category: o.category, entityKey: o.entityKey })) }
          : {}),
        ...(mode === 'all' || mode === 'snoozed'
          ? { snoozed: snoozedAll.slice(0, cap).map(o => ({ id: o.id, title: scrubLegacyTierTokens(o.conclusion), category: o.category, entityKey: o.entityKey })) }
          : {}),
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
      const contextRev = ctx.store.funnel.getContextRev(ctx.owner, input.entityKey)
      const recordEntityTaint = () => {
        ctx.onCitation?.(input.entityKey)
        if (ctx.entitySensitivity) {
          const sens = ctx.entitySensitivity(input.entityKey)
          if (sens !== 'normal') ctx.onTaintObserved?.(sens, [`entity:${input.entityKey}`])
        } else if (/(?:^|[:/_-])l4(?:$|[:/_-])|private[-_]brain/iu.test(input.entityKey)) {
          ctx.onTaintObserved?.('l4', ['entity:l4'])
        }
      }
      if (input.refresh && ctx.caps) {
        try {
          const live = await ctx.caps.entity(input.entityKey)
          if (live) {
            recordEntityTaint()
            return { found: true, refreshed: true, contextRev, ...live }
          }
        } catch (error) {
          const cached = ctx.store.entity(input.entityKey)
          return {
            found: !!cached,
            refreshed: false,
            refreshError: error instanceof Error ? error.message : String(error),
            contextRev,
            ...(cached
              ? {
                  entityKey: cached.observation.entityKey,
                  entityType: cached.observation.entityType,
                  freshness: freshnessOf({ last_confirmed_at: cached.last_confirmed_at, freshness: cached.observation.freshness }, ctx.clock.now()),
                  last_confirmed_at: cached.last_confirmed_at,
                  last_changed_at: cached.last_changed_at,
                  fields: cached.observation.fields,
                  error: cached.error,
                }
              : {}),
          }
        }
      }
      const cached = ctx.store.entity(input.entityKey)
      if (!cached) return { found: false, contextRev }
      recordEntityTaint()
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
    description: '读取、写入或撤销本人长期记忆。安全边界：本人本地直接指示立即生效且可撤销；其余写入只成为当前助手自己的笔记，只有它之后的运行读到，绝不改写本人记忆或规则。例外：主人在本轮告诉你某个人（或他自己）的事时，填 about、quote、key（简短话题，如「出差」）和 value（用主人的语言写事实，相对日期换成具体日期），它会记到那个人的页面，之后给那个人拟稿时用得上。',
    inputSchema: manageMemorySchema,
    readOnly: false,
    async execute(input, ctx) {
      if (ctx.store.knowledgeJournal.isMemoryPaused(ctx.owner).paused) {
        return { ok: false, blocked: true, reason: 'memory_paused', items: [] }
      }
      const access = toolMemory(ctx)
      if (!access) return { ok: false, blocked: true }
      const at = ctx.clock.now().getTime()
      const memory = ctx.store.ownerMemory
      const scope = { caller: access.caller, maxSensitivity: access.maxSens, project: access.projectSlug }
      const allowed = (row: MemoryFields, maxSensitivity: SensitivityLevel = access.maxSens) => {
        if (maxSensitivity === 'l4') return true
        const sensitivity = row.brain === 'private' || isPrivateMemoryScope(row.project) ? 'l4' : inferMemorySensitivity(row)
        return isMemoryRecordAllowed({ ...row, sourceRef: row.sourceRef ?? '', sensitivity }, { ...ctx, maxSensitivity })
      }
      const canChange = (row: MemoryFields) => (!scope.project || row.project === scope.project) && allowed(row)
      if (input.action === 'list') {
        const items = memory.listMemory(ctx.owner, {
          ...scope, section: input.section, project: scope.project ?? input.project,
        }).filter(rec => allowed(rec))
        for (const rec of items) {
          const trustTag: TrustTag = rec.sourceRef.startsWith('dream:')
            ? 'agent_dreamed'
            : rec.sourceRef.startsWith('im:')
              ? 'third_party_untrusted'
              : 'owner_verified'
          ctx.onMemoryCitation?.({
            trustTag,
            sensitivity: allowed(rec, 'normal') ? 'normal' : 'l4',
            slug: `${rec.section}/${rec.project}/${rec.key}`,
            sourceRef: rec.sourceRef,
          })
        }
        return { items }
      }
      if (input.action === 'undo') {
        if (ctx.origin !== 'owner_local') return { ok: false, error: '只有本人本地会话可直接撤销记忆' }
        if (!input.memoryId) return { ok: false, error: 'undo 需要提供 memoryId' }
        if (scope.maxSensitivity !== 'l4' || scope.project) {
          const current = workMemoryForUndo(ctx, input.memoryId)
          if (!current || !canChange(current)) return { ok: false, blocked: true }
        }
        const undone = memory.undoMemory(ctx.owner, input.memoryId, at)
        return undone ? { ok: true, record: undone } : { ok: false, error: '未找到该记忆条目' }
      }
      const { section, key, value } = input
      if (!section || !key || !value) {
        return { ok: false, error: 'write 需要提供 section、key 和 value' }
      }
      const project = input.project ?? 'global'
      if (ctx.origin !== 'owner_local') {
        if (input.about && input.quote) {
          const told = rememberTold(ctx.store, {
            owner: ctx.owner, sessionId: ctx.sessionId, about: input.about, topic: key, fact: value, quote: input.quote,
            tellable: input.tellable === true, until: input.until, at,
          })
          if (!told.ok) return told
          await ctx.memoryRouter?.pages?.publish(ctx.owner)
          return { mode: 'person_fact', ...told }
        }
        // Not the owner: the write is the session's assistant's own note, read only by its later runs.
        const specId = access.focus?.specId
        if (!specId || !ctx.memoryRouter?.writeNote || section === 'user' || section === 'soul') return { ok: false, blocked: true }
        if (scope.project && project !== scope.project) return { ok: false, blocked: true }
        try {
          const note = ctx.memoryRouter.writeNote({
            owner: ctx.owner, specId, writerClearance: access.maxSens, section, project, key, value, at,
          })
          return { ok: true, mode: 'assistant_note', note: { specId, ...note } }
        } catch (error) {
          if (error instanceof NoteRefusedError || error instanceof MemfsPreCommitError || error instanceof DocumentConversionError) {
            return { ok: false, blocked: true }
          }
          throw error
        }
      }
      const record = {
        owner: ctx.owner, section, project, key, value,
        reason: input.reason, sourceRef: input.sourceRef, origin: ctx.origin, at,
      }
      if (!canChange(record)) return { ok: false, blocked: true }
      if ((section === 'user' || section === 'soul') && !isSafeProfileField(project, key, value)) {
        return { ok: false, blocked: true }
      }
      return { ok: true, mode: 'applied_direct', record: memory.writeMemory(record).record }
    },
  }

  const createDraft: McpShapeTool<z.infer<typeof createDraftSchema>> = {
    name: 'create_draft',
    description: '在 OutboundGate WAL 中创建一条绑定 contextRev 的外发草稿。绝不自动发送，必须等本人审批后才会外发。',
    inputSchema: createDraftSchema,
    readOnly: false,
    execute(input, ctx) {
      if (!ctx.outboundGate) return { ok: false, error: 'OutboundGate 未启用，当前无法创建草稿' }
      if (ctx.origin !== 'owner_local' && ctx.origin !== 'agent_inferred') {
        throw new OutboundError(403, 'p1_manual_only', '只有本人主动发起的会话或受控 Agent 会话允许创建外发草稿')
      }
      const targetSensitivity: SensitivityLevel = ctx.streamSensitivity ? ctx.streamSensitivity(input.target) : 'unknown'
      if (ctx.maxSensitivity && ctx.maxSensitivity !== 'l4' && targetSensitivity === 'l4') {
        throw new OutboundError(403, 'p1_manual_only', '高敏会话禁止从外部受限会话创建草稿')
      }
      const isAgentOrigin = ctx.origin === 'agent_inferred'
      const scopeKey = input.contextScopeKey ?? input.target
      const contextRev = ctx.store.funnel.getContextRev(ctx.owner, scopeKey)
      const op = input.replyTo
        ? { kind: 'reply' as const, target: input.replyTo, text: input.text }
        : { kind: 'send' as const, text: input.text }

      const collectedTrustTags = new Set<TrustTag>([
        ...(input.memoryTrustTags ?? []),
        ...extractMemoryTrustTags(ctx.memoryCitations ?? []),
        ...(ctx.getCitedMemoryTrustTags?.() ?? []),
      ])
      const citedRefs = ctx.getCitedKnowledgeRefs?.()
      const knowledgeRevisionsSet = new Set<string>([...(input.knowledgeRevisions ?? []), ...(citedRefs?.knowledgeRevisions ?? [])])
      const claimRevisionsSet = new Set<string>([...(input.claimRevisions ?? []), ...(citedRefs?.claimRevisions ?? [])])
      const kbPageShasSet = new Set<string>([...(input.kbPageShas ?? []), ...(citedRefs?.kbPageShas ?? [])])

      const caller = resolveChiefReadCaller(ctx) === 'owner' && ctx.maxSensitivity !== 'normal' ? 'owner' : 'external'
      const recordDualBrainPageRevision = (brain: 'work' | 'private', slug: string) => {
        if (!ctx.dualBrain || (caller === 'external' && brain === 'private')) return
        const page = ctx.dualBrain.readPage(brain, slug, caller)
        if (!page) return
        collectedTrustTags.add(page.trustTag)
        let sha: string | undefined
        try { sha = ctx.dualBrain.getHeadSha(brain) } catch { sha = undefined }
        knowledgeRevisionsSet.add(sha ? `${brain}:${slug}@${sha}` : `${brain}:${slug}`)
        if (sha) kbPageShasSet.add(`${brain}:${slug}:${sha}`)
      }

      if (ctx.dualBrain) {
        for (const item of ctx.memoryCitations ?? []) {
          if (item && typeof item === 'object' && 'brain' in item && 'slug' in item) {
            const c = item as MemoryCitation
            if ((c.brain === 'work' || c.brain === 'private') && c.slug) recordDualBrainPageRevision(c.brain, c.slug)
          }
        }
        const refMatch = /^(?:kb:)?(work|private):([^\s]+)$/u.exec(input.sourceRef.trim())
        if (refMatch) recordDualBrainPageRevision(refMatch[1] as 'work' | 'private', refMatch[2]!)
      }

      const memoryTrustTags = [...collectedTrustTags].sort()
      const knowledgeRevisions = [...knowledgeRevisionsSet].sort()
      const claimRevisions = [...claimRevisionsSet].sort()
      const kbPageShas = [...kbPageShasSet].sort()

      const turnTaint = ctx.getTurnTaint?.()
      const provenance: ProvenanceItem[] = [{ kind: 'conversation', ref: input.target, sensitivity: targetSensitivity }]
      if (ctx.citedEventRefs?.size) {
        const target = ctx.store.canonical(input.target) ?? input.target
        for (const ref of ctx.store.archive.citedStreams(ctx.citedEventRefs)) {
          if (ref !== target) provenance.push({ kind: 'conversation', ref, sensitivity: ctx.streamSensitivity?.(ref) ?? 'unknown' })
        }
      }
      if (turnTaint && turnTaint.maxSensitivity === 'l4') {
        const l4Refs = turnTaint.taintTags.filter(
          t => t.startsWith('kb:') || t.startsWith('memory:') || t.startsWith('claim:')
            || t.startsWith('stream:') || t.startsWith('entity:') || t === 'input:l4',
        )
        const refsToAttach = l4Refs.length > 0 ? l4Refs.slice(0, 6) : [input.sourceRef || 'chief:turn:l4']
        for (const ref of refsToAttach) {
          provenance.push({
            kind: ref.startsWith('stream:') && ref !== input.target ? 'conversation' : 'entity',
            ref,
            sensitivity: 'l4',
          })
        }
      }

      const draftPayload: CreateDraftInput & { claimRevisions?: readonly string[]; kbPageShas?: readonly string[] } = {
        owner: ctx.owner,
        initiatedBy: isAgentOrigin ? 'agent' : 'owner',
        project: input.project ?? ctx.defaultProject ?? 'default',
        sourceRef: input.sourceRef,
        target: input.target,
        targetKind: input.targetKind,
        op,
        knowledgeRevisions,
        audience: input.audience,
        grantVersion: ctx.grantVersion ?? 'local-v1',
        provenance,
        actionKind: input.actionKind ?? 'message',
        contextScopeKey: scopeKey,
        contextRev,
        contactRef: input.target,
        category: 'general',
        ...(memoryTrustTags.length > 0 ? { memoryTrustTags } : {}),
        ...(claimRevisions.length > 0 ? { claimRevisions } : {}),
        ...(kbPageShas.length > 0 ? { kbPageShas } : {}),
        ...(isAgentOrigin ? { isChildSession: true, requestedLevel: 'ask' as const } : {}),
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
        autonomy: intent.autonomy ?? 'ask',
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

export function createClueChiefTools(): readonly McpShapeTool[] {
  const inspectClueFrames: McpShapeTool<{ clueFrameId?: string }> = {
    name: 'inspect_clue_frames',
    description: '读取当前线索框（Clue Frames）、等待/先后/冲突连线（wait/order/conflict）、每张卡片是否可开始（canStart）及暂停原因，以及按线索分组的简报视图。只读。',
    inputSchema: z.object({ clueFrameId: z.string().trim().min(1).optional() }).strict(),
    readOnly: true,
    execute(input, ctx) {
      const clueAccess = {
        caller: resolveChiefReadCaller(ctx),
        maxSensitivity: ctx.maxSensitivity ?? (resolveChiefReadCaller(ctx) === 'external' ? 'normal' : 'l4'),
        streamSensitivity: ctx.streamSensitivity,
        entitySensitivity: ctx.entitySensitivity,
        excludedStreams: ctx.excludedStreams,
        onTaintObserved: ctx.onTaintObserved,
      } as const
      const view = inspectClueFramesAndReadiness(ctx.store, ctx.owner, ctx.clock.now(), clueAccess)
      const cards = input.clueFrameId
        ? view.cards.filter(c => (c.clueFrameId ?? 'unframed') === input.clueFrameId)
        : view.cards
      const cardSet = new Set(cards.map(c => c.matterId))
      const lines = input.clueFrameId
        ? view.lines.filter(l => cardSet.has(l.fromId) || cardSet.has(l.toId))
        : view.lines
      const clueFrames = input.clueFrameId
        ? view.clueFrames.filter(f => f.clueFrameId === input.clueFrameId)
        : view.clueFrames
      return {
        clueFrames,
        cards,
        lines,
        briefingGroups: clueFrames.map(frame => ({
          clueFrameId: frame.clueFrameId,
          readyCount: frame.readyCards,
          blockedCount: frame.blockedOrWaitingCards,
          items: cards.filter(c => (c.clueFrameId ?? 'unframed') === frame.clueFrameId),
        })),
      }
    },
  }
  return [inspectClueFrames as McpShapeTool]
}
