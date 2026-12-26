import { z } from 'zod'
import type { ChiefToolContext, McpShapeTool } from '../../chief/tools.ts'
import type { Ref } from '../../domain.ts'
import { isSensitivityPermitted } from '../../harness/schema.ts'
import { matterStreams, resolveSessionBackedStreams, staysOnThisMac } from '../../knowledge/fixed-context-data.ts'
import { UnifiedMatterLedger } from '../../personal/matters.ts'
import { TaskLines } from '../../storage/task-lines.ts'
import type { SensitivityLevel } from '../../tools/registry.ts'

function hasTable(ctx: ChiefToolContext, tableName: string): boolean {
  try {
    const row = ctx.store.rawDb
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
      .get(tableName)
    return Boolean(row)
  } catch {
    return false
  }
}

function parseStringArrayJson(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function isStreamVisible(
  ctx: ChiefToolContext,
  streamId: string | null | undefined,
  excluded: ReadonlySet<string>,
  maxSens: SensitivityLevel,
): boolean {
  if (!streamId) return true
  if (excluded.has(streamId)) return false
  if (ctx.streamSensitivity) {
    // A matter made from a chat counts as the chat it came from.
    for (const stream of resolveSessionBackedStreams(ctx.store, ctx.owner, [streamId])) {
      const sens = ctx.streamSensitivity(stream as Ref)
      // An agent always sees the owner's list of matters, except those of a source kept on this Mac.
      if (sens === 'l4' || ctx.origin !== 'agent_inferred') {
        if (!isSensitivityPermitted(sens, maxSens)) return false
      }
    }
  }
  return true
}

function collectVisibleLines(
  ctx: ChiefToolContext,
): Array<{ from: string; to: string; kind: string; origin: string; scheduledAt?: string }> {
  const combined = new Map<string, { from: string; to: string; kind: string; origin: string; scheduledAt?: string }>()
  if (hasTable(ctx, 'task_lines')) {
    for (const l of new TaskLines(ctx.store.rawDb, ctx.owner).list()) {
      if (l.origin === 'removed') continue
      combined.set(`${l.from}\0${l.to}\0${l.kind}`, {
        from: l.from, to: l.to, kind: l.kind, origin: l.origin,
        ...(l.scheduledAt ? { scheduledAt: l.scheduledAt } : {}),
      })
    }
  }
  return [...combined.values()]
}

function loadMatterVisibility(ctx: ChiefToolContext): {
  allRows: Array<Record<string, unknown>>
  visibleIds: Set<string>
  hiddenIds: Set<string>
  activeIds: Set<string>
  finishedIds: Set<string>
} {
  const maxSens: SensitivityLevel = ctx.maxSensitivity ?? 'normal'
  const excluded = new Set<string>((ctx.excludedStreams?.() ?? []).map(String))
  const hiddenSituationIds = new Set<string>()
  if (hasTable(ctx, 'situations')) {
    const sitRows = ctx.store.rawDb.prepare(
      'SELECT situation_id, brain, max_sensitivity FROM situations WHERE owner=?',
    ).all(ctx.owner) as Array<{ situation_id: string; brain: string; max_sensitivity: SensitivityLevel }>
    for (const s of sitRows) {
      if (!isSensitivityPermitted(s.max_sensitivity, maxSens) || (s.brain === 'private' && maxSens !== 'l4')) {
        hiddenSituationIds.add(s.situation_id)
      }
    }
    if (hasTable(ctx, 'situation_episodes')) {
      const epRows = ctx.store.rawDb.prepare(
        'SELECT situation_id, stream_id, sensitivity FROM situation_episodes WHERE owner=? AND situation_id IS NOT NULL',
      ).all(ctx.owner) as Array<{ situation_id: string; stream_id: string; sensitivity: SensitivityLevel }>
      for (const ep of epRows) {
        if (!isSensitivityPermitted(ep.sensitivity, maxSens) || !isStreamVisible(ctx, ep.stream_id, excluded, maxSens)) {
          hiddenSituationIds.add(ep.situation_id)
        }
      }
    }
  }
  const allRows = hasTable(ctx, 'matters')
    ? (ctx.store.rawDb.prepare(
        'SELECT * FROM matters WHERE owner=? ORDER BY updated_at_ms DESC',
      ).all(ctx.owner) as Array<Record<string, unknown>>)
    : []
  const ledger = new UnifiedMatterLedger(ctx.store.rawDb)
  const visibleIds = new Set<string>()
  const hiddenIds = new Set<string>()
  const activeIds = new Set<string>()
  // The reply gate's rule: only a finished matter lets others go on. One the owner ignored still holds them.
  const finishedIds = new Set<string>()
  for (const r of allRows) {
    const id = String(r.matter_id ?? '')
    if (!id) continue
    const status = String(r.status ?? 'pending_owner')
    if (!['resolved', 'cancelled', 'ignored'].includes(status)) activeIds.add(id)
    if (status === 'resolved' || status === 'cancelled') finishedIds.add(id)
    const clueFrameId = typeof r.clue_frame_id === 'string' ? r.clue_frame_id : null
    const streams = [
      ...(typeof r.primary_session_id === 'string' ? [r.primary_session_id] : []),
      ...parseStringArrayJson(r.session_ids_json),
    ]
    const blockedBySit = Boolean(clueFrameId && hiddenSituationIds.has(clueFrameId))
    const blockedByStream = streams.some(s => !isStreamVisible(ctx, s, excluded, maxSens))
    const matter = ledger.mapMatter(r)
    const blockedByOrigin = maxSens !== 'l4' && (staysOnThisMac(ctx.store, ctx.owner, matter)
      || matterStreams(ctx.store, ctx.owner, matter).some(s => ctx.streamSensitivity?.(s as Ref) === 'l4'))
    if (blockedBySit || blockedByStream || blockedByOrigin) {
      hiddenIds.add(id)
    } else {
      visibleIds.add(id)
    }
  }
  return { allRows, visibleIds, hiddenIds, activeIds, finishedIds }
}

export function createChiefCanvasTools(baseTools: readonly McpShapeTool[]): readonly McpShapeTool[] {
  const listMattersSchema = z.object({
    status: z.enum(['all', 'open', 'pending_owner', 'waiting_other', 'in_progress', 'snoozed', 'resolved']).optional(),
    clueFrameId: z.string().trim().min(1).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }).strict()
  const listMatters: McpShapeTool<z.infer<typeof listMattersSchema>> = {
    name: 'list_matters',
    description: 'List sensitivity-filtered open/tracked matters with clue frame grouping, task-line dependencies (wait/order/conflict), and full-set readiness (canStart). Read-only.',
    inputSchema: listMattersSchema,
    readOnly: true,
    replay: 'safe',
    async execute(input, ctx) {
      const cap = input.limit ?? 40
      const lines = collectVisibleLines(ctx)
      if (hasTable(ctx, 'matters')) {
        const { allRows, visibleIds, activeIds, finishedIds } = loadMatterVisibility(ctx)
        const filtered = allRows
          .filter(r => visibleIds.has(String(r.matter_id ?? '')))
          .filter(r => !input.clueFrameId || String(r.clue_frame_id ?? '') === input.clueFrameId)
          .filter(r => {
            if (!input.status || input.status === 'all') return true
            const id = String(r.matter_id ?? '')
            return input.status === 'open' ? activeIds.has(id) : String(r.status ?? '') === input.status
          })
          .slice(0, cap)
        const items = filtered.map(r => {
          const id = String(r.matter_id ?? '')
          const allWaitingOn = lines.filter(l => l.kind === 'wait' && l.to === id && !finishedIds.has(l.from)).map(l => l.from)
          const allOrderPreds = lines.filter(l => l.kind === 'order' && l.to === id && !finishedIds.has(l.from)).map(l => l.from)
          const allConflicts = lines.filter(l => l.kind === 'conflict' && (l.from === id || l.to === id) && !finishedIds.has(l.from === id ? l.to : l.from)).map(l => l.from === id ? l.to : l.from)
          const visibleWaitingOn = allWaitingOn.filter(mid => visibleIds.has(mid))
          const visibleOrderPreds = allOrderPreds.filter(mid => visibleIds.has(mid))
          const visibleConflicts = allConflicts.filter(mid => visibleIds.has(mid))
          const hiddenBlockerCount =
            (allWaitingOn.length - visibleWaitingOn.length)
            + (allConflicts.length - visibleConflicts.length)
          return {
            matterId: id,
            title: String(r.title ?? ''),
            status: String(r.status ?? 'pending_owner'),
            clueFrameId: r.clue_frame_id ? String(r.clue_frame_id) : null,
            dueAtMs: typeof r.due_at_ms === 'number' ? r.due_at_ms : null,
            canStart: allWaitingOn.length === 0 && allConflicts.length === 0,
            waitingOnMatterIds: visibleWaitingOn,
            predecessorOrderMatterIds: visibleOrderPreds,
            conflictMatterIds: visibleConflicts,
            ...(hiddenBlockerCount > 0 ? { hiddenBlockerCount } : {}),
          }
        })
        return { ok: true, source: 'matters', count: items.length, matters: items }
      }
      const listObs = baseTools.find(t => t.name === 'list_obligations')!
      const obs = await listObs.execute({ disposition: 'all', limit: 50 }, ctx) as {
        asOf: string
        counts: Record<string, number>
        interrupt?: Array<{ id: string; title: string; dueAt?: string | null; project?: string; clueFrameId?: string | null; canStart?: boolean }>
        pending_me?: Array<{ id: string; title: string; dueAt?: string | null; project?: string; clueFrameId?: string | null; canStart?: boolean }>
        waiting_other?: Array<{ id: string; title: string; dueAt?: string | null; project?: string; clueFrameId?: string | null; canStart?: boolean }>
        brief?: Array<{ id: string; title: string; dueAt?: string | null; project?: string; clueFrameId?: string | null; canStart?: boolean }>
        snoozed?: Array<{ id: string; title: string; dueAt?: string | null; clueFrameId?: string | null; canStart?: boolean }>
        done_today?: Array<{ id: string; title: string; dueAt?: string | null; clueFrameId?: string | null }>
      }
      const fullOpen = [
        ...(obs.interrupt ?? []).map(i => ({ ...i, status: 'pending_owner' as const, isOpen: true })),
        ...(obs.pending_me ?? []).map(i => ({ ...i, status: 'pending_owner' as const, isOpen: true })),
        ...(obs.waiting_other ?? []).map(i => ({ ...i, status: 'waiting_other' as const, isOpen: true })),
        ...(obs.brief ?? []).map(i => ({ ...i, status: 'pending_owner' as const, isOpen: true })),
        ...(obs.snoozed ?? []).map(i => ({ ...i, status: 'snoozed' as const, isOpen: true })),
      ]
      const fullAll = [
        ...fullOpen,
        ...(obs.done_today ?? []).map(i => ({ ...i, status: 'resolved' as const, isOpen: false, canStart: undefined })),
      ]
      const visibleOpenIds = new Set(fullOpen.map(i => i.id))
      const knownResolvedIds = new Set((obs.done_today ?? []).map(i => i.id))
      const storeOpenIds = new Set<string>(visibleOpenIds)
      if (hasTable(ctx, 'open_loops')) {
        const rows = ctx.store.rawDb.prepare(
          'SELECT loop_id, state FROM open_loops WHERE owner=?',
        ).all(ctx.owner) as Array<{ loop_id: string; state: string }>
        for (const r of rows) {
          if (['done', 'resolved', 'ignored', 'cancelled', 'closed'].includes(r.state)) knownResolvedIds.add(r.loop_id)
          else storeOpenIds.add(r.loop_id)
        }
      }
      const returnedNonSnoozedOpen = (obs.interrupt?.length ?? 0) + (obs.pending_me?.length ?? 0) + (obs.waiting_other?.length ?? 0) + (obs.brief?.length ?? 0)
      const truncatedOrHidden = (obs.counts?.total_open ?? 0) > returnedNonSnoozedOpen
        || (obs.counts?.snoozed ?? 0) > (obs.snoozed?.length ?? 0)
        || (obs.counts?.sensitivity_blocked ?? 0) > 0
      const isBlockerActive = (otherId: string) =>
        storeOpenIds.has(otherId) || (truncatedOrHidden && !knownResolvedIds.has(otherId))

      const filtered = fullAll
        .filter(item => !input.clueFrameId || (item.clueFrameId ?? null) === input.clueFrameId)
        .filter(item => {
          if (!input.status || input.status === 'all') return true
          return input.status === 'open' ? item.isOpen : item.status === input.status
        })
        .slice(0, cap)
      const matters = filtered.map(item => {
        const allWaitingOn = lines.filter(l => l.kind === 'wait' && l.to === item.id && isBlockerActive(l.from)).map(l => l.from)
        const visibleWaitingOn = allWaitingOn.filter(id => visibleOpenIds.has(id))
        const visibleOrderPreds = lines.filter(l => l.kind === 'order' && l.to === item.id && visibleOpenIds.has(l.from)).map(l => l.from)
        const allConflicts = lines.filter(l => l.kind === 'conflict' && (l.from === item.id || l.to === item.id) && isBlockerActive(l.from === item.id ? l.to : l.from)).map(l => l.from === item.id ? l.to : l.from)
        const visibleConflicts = allConflicts.filter(id => visibleOpenIds.has(id))
        const hiddenBlockerCount = (allWaitingOn.length - visibleWaitingOn.length) + (allConflicts.length - visibleConflicts.length)
        return {
          matterId: item.id,
          title: item.title,
          status: item.status,
          clueFrameId: item.clueFrameId ?? null,
          dueAt: item.dueAt ?? null,
          canStart: item.canStart !== false && allWaitingOn.length === 0 && allConflicts.length === 0,
          waitingOnMatterIds: visibleWaitingOn,
          predecessorOrderMatterIds: visibleOrderPreds,
          conflictMatterIds: visibleConflicts,
          ...(hiddenBlockerCount > 0 ? { hiddenBlockerCount } : {}),
        }
      })
      return { ok: true, source: 'obligations_projection', asOf: obs.asOf, count: matters.length, matters }
    },
  }

  const listClueFramesSchema = z.object({
    limit: z.number().int().min(1).max(60).optional(),
  }).strict()
  const listClueFrames: McpShapeTool<z.infer<typeof listClueFramesSchema>> = {
    name: 'list_clue_frames',
    description: 'Inspect sensitivity-filtered causal clue frames and task-line dependencies (wait, order, conflict) on the canvas (read-only).',
    inputSchema: listClueFramesSchema,
    readOnly: true,
    replay: 'safe',
    execute(input, ctx) {
      const cap = input.limit ?? 30
      const maxSens: SensitivityLevel = ctx.maxSensitivity ?? 'normal'
      const excluded = new Set<string>((ctx.excludedStreams?.() ?? []).map(String))
      const { hiddenIds } = loadMatterVisibility(ctx)
      const allLines = collectVisibleLines(ctx)
      const visibleLines = allLines.filter(l => !hiddenIds.has(l.from) && !hiddenIds.has(l.to))

      const frames: Array<{
        frameId: string
        title: string
        status: string
        memberIds: string[]
      }> = []
      if (hasTable(ctx, 'situations')) {
        const rows = ctx.store.rawDb.prepare(
          'SELECT situation_id, brain, title, lifecycle, max_sensitivity FROM situations WHERE owner=? ORDER BY last_activity_at DESC',
        ).all(ctx.owner) as Array<{
          situation_id: string
          brain: string
          title: string
          lifecycle: string
          max_sensitivity: SensitivityLevel
        }>
        const hasIndex = hasTable(ctx, 'artifacts_index')
        const hasEpisodes = hasTable(ctx, 'situation_episodes')
        for (const row of rows) {
          if (frames.length >= cap) break
          if (!isSensitivityPermitted(row.max_sensitivity, maxSens)) continue
          if (row.brain === 'private' && maxSens !== 'l4') continue
          if (hasEpisodes) {
            const epRows = ctx.store.rawDb.prepare(
              'SELECT stream_id, sensitivity FROM situation_episodes WHERE owner=? AND situation_id=?',
            ).all(ctx.owner, row.situation_id) as Array<{ stream_id: string; sensitivity: SensitivityLevel }>
            if (epRows.some(ep => !isSensitivityPermitted(ep.sensitivity, maxSens) || !isStreamVisible(ctx, ep.stream_id, excluded, maxSens))) {
              continue
            }
          }
          const members = hasIndex
            ? (ctx.store.rawDb.prepare(
                'SELECT artifact_key, sensitivity FROM artifacts_index WHERE owner=? AND situation_id=? ORDER BY updated_at DESC',
              ).all(ctx.owner, row.situation_id) as Array<{ artifact_key: string; sensitivity: SensitivityLevel }>)
                .filter(m => isSensitivityPermitted(m.sensitivity, maxSens))
                .slice(0, 50)
                .map(m => m.artifact_key)
            : []
          frames.push({ frameId: row.situation_id, title: row.title, status: row.lifecycle, memberIds: members })
        }
      }
      return {
        ok: true,
        frameCount: frames.length,
        lineCount: visibleLines.length,
        frames,
        lines: visibleLines,
      }
    },
  }

  return [
    listMatters as McpShapeTool,
    listClueFrames as McpShapeTool,
  ]
}
