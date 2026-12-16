import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Obligation } from '../domain.ts'
import {
  AttentionEngine,
  formatAttentionDay,
  type CoalescedDigestSummary,
} from '../proactivity/attention.ts'
import { buildGradedDigest, inferDigestSlot } from '../proactivity/engine.ts'
import { ensureUnifiedBriefingsSchema as ensureUnifiedBriefingsSchemaMigration } from '../storage/migrations/index.ts'
import {
  scrubBriefingText,
  slotToScheduledTrigger,
  type BuildUnifiedBriefingInput,
  type UnifiedBriefing,
  type UnifiedBriefingDataGaps,
  type UnifiedBriefingDreamRun,
  type UnifiedBriefingHarnessRun,
  type UnifiedBriefingItem,
  type UnifiedBriefingLearningProposal,
  type UnifiedBriefingMorningNote,
  type UnifiedBriefingPlanes,
} from './unified-briefing-types.ts'
import { hostTimeZone } from '../clock.ts'

const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')

export function buildUnifiedBriefing<T extends Obligation & { project?: string }>(
  input: BuildUnifiedBriefingInput<T>,
): UnifiedBriefing {
  const now = input.now ?? new Date()
  const nowMs = now.getTime()
  const timeZone = input.timeZone ?? hostTimeZone()
  const slot = input.slot ?? inferDigestSlot(nowMs, timeZone)
  const trigger = input.trigger ?? slotToScheduledTrigger(slot)

  const graded = buildGradedDigest(input.store, input.owner, now, input.funnel, { slot, timeZone })
  const db = input.store.rawDb
  const hasTable = (name: string) =>
    Boolean(db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))

  const pendingMeMap = new Map<string, UnifiedBriefingItem>()
  for (const i of graded.sections.interrupt) {
    pendingMeMap.set(i.id, { id: i.id, title: i.title, project: i.project, category: i.category, disposition: 'interrupt', dueAt: i.dueAt, reason: i.reason })
  }
  for (const i of graded.sections.ledger.pending_me) {
    if (!pendingMeMap.has(i.id)) {
      pendingMeMap.set(i.id, { id: i.id, title: i.title, project: i.project, category: i.category, disposition: 'ledger', dueAt: i.dueAt })
    }
  }
  for (const extra of input.ledgerAdditions?.pending_me ?? []) {
    if (!pendingMeMap.has(extra.id)) pendingMeMap.set(extra.id, extra)
  }

  const waitingMap = new Map<string, UnifiedBriefingItem>()
  for (const i of graded.sections.ledger.waiting_other) {
    waitingMap.set(i.id, { id: i.id, title: i.title, project: i.project, category: i.category, disposition: 'ledger', dueAt: i.dueAt })
  }
  for (const extra of input.ledgerAdditions?.waiting_other ?? []) {
    if (!waitingMap.has(extra.id)) waitingMap.set(extra.id, extra)
  }
  for (const loop of input.store.openLoops.listUnifiedLoops(input.owner, { states: ['detected', 'pre_researching', 'pending_me', 'waiting_other', 'answered_unverified'] })) {
    const refId = loop.originId && (pendingMeMap.has(loop.originId) || waitingMap.has(loop.originId)) ? loop.originId : loop.loopId
    if (pendingMeMap.has(refId) || waitingMap.has(refId) || loop.kind === 'candidate' || loop.originSource === 'funnel_candidates') continue
    const dueAt = loop.dueAt != null ? new Date(loop.dueAt).toISOString() : loop.slaDueAt != null ? new Date(loop.slaDueAt).toISOString() : null
    const item: UnifiedBriefingItem = { id: loop.loopId, title: scrubBriefingText(loop.title), project: loop.project ?? 'default', category: loop.kind, disposition: loop.tier === 'L1' ? 'interrupt' : 'ledger', dueAt, ...(loop.summary ? { reason: scrubBriefingText(loop.summary) } : {}) }
    if (loop.state === 'waiting_other' || loop.unifiedState === 'answered_unverified') waitingMap.set(loop.loopId, item)
    else pendingMeMap.set(loop.loopId, item)
  }
  const pending_me = [...pendingMeMap.values()]
  const waiting_other = [...waitingMap.values()]

  const completedMap = new Map<string, UnifiedBriefingItem>()
  for (const doneItem of input.funnel.done_today) {
    completedMap.set(doneItem.id, {
      id: doneItem.id,
      title: scrubBriefingText(doneItem.conclusion),
      project: doneItem.project ?? 'default',
      category: doneItem.category,
      priority: doneItem.priority,
      disposition: 'ledger',
      dueAt: doneItem.dueAt ?? null,
      changeKind: 'completed',
    })
  }
  for (const extra of input.ledgerAdditions?.completed ?? []) {
    if (!completedMap.has(extra.id)) completedMap.set(extra.id, extra)
  }
  const completed = [...completedMap.values()]

  const funnel_brief: UnifiedBriefingItem[] = input.funnel.dispositions.brief.map((b) => ({
    id: b.id,
    title: scrubBriefingText(b.title),
    project: b.project,
    category: b.category,
    disposition: 'brief',
    dueAt: b.dueAt ?? null,
    ...(b.reason ? { reason: scrubBriefingText(b.reason) } : {}),
  }))

  const day = formatAttentionDay(nowMs, timeZone)
  const attention = input.attentionEngine ?? (db ? new AttentionEngine(db, { timeZone, urgentCategories: () => input.store.context.packRegistry.allUrgentCategories() }) : undefined)
  const coalesced_attention: CoalescedDigestSummary = attention
    ? attention.getCoalescedDigestSummary(input.owner, day)
    : { day, totalCount: 0, byScope: [], entries: [] }

  const kb_dream_runs: UnifiedBriefingDreamRun[] = input.store.knowledgeJournal
    .listDreamRuns(input.owner, { limit: 10 })
    .map((d) => ({
      dreamId: d.dreamId,
      triggerKind: d.triggerKind,
      status: d.status,
      branchName: d.branchName,
      baseSha: d.baseSha,
      headSha: d.headSha,
      pagesUpdated: d.pagesUpdated,
      diffSummary: scrubBriefingText(d.diffSummary),
      diffRef: `/api/kb/dream/${encodeURIComponent(d.dreamId)}/diff`,
      revertRef: `/api/kb/dream/${encodeURIComponent(d.dreamId)}/revert`,
      createdAt: d.createdAt,
    }))

  const learning_proposals: UnifiedBriefingLearningProposal[] = []
  if (db && hasTable('learning_proposals')) {
    const propRows = db
      .prepare(
        `SELECT proposal_id, kind, scope_key, payload_json, status, created_at
         FROM learning_proposals
         WHERE owner = ? AND status = 'open'
         ORDER BY created_at DESC LIMIT 20`,
      )
      .all(input.owner)
    for (const r of propRows) {
      let payload: Record<string, unknown> = {}
      try {
        payload = JSON.parse(String(r.payload_json ?? '{}')) as Record<string, unknown>
      } catch {
        payload = {}
      }
      learning_proposals.push({
        proposalId: String(r.proposal_id),
        source: 'learning_proposals',
        kind: String(r.kind),
        scopeKey: String(r.scope_key),
        status: String(r.status),
        summary: scrubBriefingText(`${String(r.kind)} (${String(r.scope_key)})`),
        payload,
        createdAt: Number(r.created_at),
      })
    }
  }
  for (const rl of input.store.ownerMemory.listLearnings(input.owner, 'pending').slice(0, 20)) {
    learning_proposals.push({
      proposalId: rl.id,
      source: 'review_learnings',
      kind: `memory:${rl.section}`,
      scopeKey: rl.project,
      status: rl.status,
      summary: scrubBriefingText(`${rl.key}: ${rl.proposedValue}`),
      payload: {
        section: rl.section,
        key: rl.key,
        proposedValue: scrubBriefingText(rl.proposedValue),
        reason: scrubBriefingText(rl.reason),
      },
      createdAt: rl.createdAt,
    })
  }

  const harness_runs: UnifiedBriefingHarnessRun[] = []
  if (db && hasTable('runs')) {
    const runRows = db
      .prepare(
        `SELECT run_id, title, state, origin_stream, updated_at
         FROM runs
         WHERE owner = ?
         ORDER BY updated_at DESC LIMIT 10`,
      )
      .all(input.owner)
    for (const r of runRows) {
      harness_runs.push({
        runId: String(r.run_id),
        title: scrubBriefingText(String(r.title)),
        state: String(r.state),
        originStream: r.origin_stream == null ? null : String(r.origin_stream),
        updatedAt: Number(r.updated_at),
      })
    }
  }

  const openGaps = input.store.allGaps().map((g) => ({
    connector: g.connector,
    ...(g.stream ? { stream: g.stream } : {}),
    from: g.from,
    to: g.to,
    reason: g.reason,
  }))
  const deadLetterBatches = input.store.funnel.listDeadLetters().map((d) => ({
    id: d.id,
    scope: d.scope,
    attempts: d.attempts,
    lastError: d.lastError,
    updatedAt: d.updatedAt,
  }))
  const data_gaps: UnifiedBriefingDataGaps = {
    openGaps,
    deadLetterBatches,
    sensitivityBlocked: input.funnel.counts.sensitivity_blocked,
  }

  const sections: UnifiedBriefing['sections'] = {
    pending_me,
    waiting_other,
    completed,
    funnel_brief,
    coalesced_attention,
    kb_dream_runs,
    learning_proposals,
    harness_runs,
    data_gaps,
  }

  const counts: UnifiedBriefing['counts'] = {
    pending_me: pending_me.length,
    waiting_other: waiting_other.length,
    completed: completed.length,
    funnel_brief: funnel_brief.length,
    coalesced_attention: coalesced_attention.totalCount,
    kb_dream_runs: kb_dream_runs.length,
    learning_proposals: learning_proposals.length,
    harness_runs: harness_runs.length,
    open_gaps: openGaps.length,
    dead_letter_batches: deadLetterBatches.length,
    sensitivity_blocked: data_gaps.sensitivityBlocked,
  }

  const contentHash = hash({ owner: input.owner, trigger, slot, sections })
  const sequence = input.sequence ?? 1
  const briefingId = `ubr_${createHash('sha256').update(`${input.owner}|${trigger}|${sequence}|${contentHash}`).digest('hex').slice(0, 16)}`

  const latestDream = kb_dream_runs[0] ?? null
  const morningNote: UnifiedBriefingMorningNote | null =
    latestDream || learning_proposals.length > 0
      ? {
          dreamId: latestDream?.dreamId ?? null,
          triggerKind: latestDream?.triggerKind ?? null,
          status: latestDream?.status ?? null,
          pagesUpdated: latestDream?.pagesUpdated ?? 0,
          diffSummary:
            latestDream?.diffSummary
            ?? `${learning_proposals.length} 条待确认学习/权限提议`,
          diffRef: latestDream?.diffRef ?? null,
          revertRef: latestDream?.revertRef ?? null,
          keepAction: latestDream ? `/api/kb/dream/${encodeURIComponent(latestDream.dreamId)}/keep` : null,
          undoAction: latestDream?.revertRef ?? null,
          pendingProposals: learning_proposals.length,
        }
      : null

  const dismissedAndMuted = [
    ...input.store.funnel.listCandidates(input.owner, { state: 'dismissed', limit: 25 }),
    ...input.store.funnel.listCandidates(input.owner, { state: 'muted', limit: 25 }),
  ]
  const planes: UnifiedBriefingPlanes = {
    inbox: [...pending_me],
    brief: [...funnel_brief, ...waiting_other, ...completed],
    suppressedCount: input.funnel.counts.suppress,
    suppressed: dismissedAndMuted.map((s) => ({
      id: s.id,
      title: scrubBriefingText(s.title),
      project: s.project,
      reason: scrubBriefingText(s.reason),
    })),
  }

  const defaultSummaryLine = scrubBriefingText(
    `[${slot}] 待你处理 ${pending_me.length} · 等他人 ${waiting_other.length} · 简报 ${funnel_brief.length} · 梦境演进 ${kb_dream_runs.length} · 待确认提议 ${learning_proposals.length}`,
  )

  const textLines: string[] = [
    graded.text,
    ...(completed.length > 0 ? [`已完成 ${completed.length} 项`] : []),
    ...(coalesced_attention.totalCount > 0
      ? [`折叠合并通知 ${coalesced_attention.totalCount} 条（覆盖 ${coalesced_attention.byScope.length} 个主题）`]
      : []),
    ...(kb_dream_runs.length > 0
      ? [`知识梦境演进 ${kb_dream_runs.length} 次（最新：${kb_dream_runs[0]!.status} / ${kb_dream_runs[0]!.diffRef}）`]
      : []),
    ...(learning_proposals.length > 0
      ? [`学习/权限提议 ${learning_proposals.length} 条待确认`]
      : []),
    ...(harness_runs.length > 0
      ? [`Harness 运行 ${harness_runs.length} 个（最新：${harness_runs[0]!.title} [${harness_runs[0]!.state}]）`]
      : []),
  ]

  return {
    version: '3.0',
    briefingId,
    sequence,
    contentHash,
    owner: input.owner,
    trigger,
    slot,
    generatedAt: now.toISOString(),
    timeZone,
    sections,
    planes,
    morningNote,
    summaryLine: defaultSummaryLine,
    counts,
    text: textLines.join('\n'),
  }
}

export async function buildUnifiedBriefingAsync<T extends Obligation & { project?: string }>(
  input: BuildUnifiedBriefingInput<T> & {
    summarize?: (briefing: UnifiedBriefing) => Promise<string | null | undefined> | string | null | undefined
  },
): Promise<UnifiedBriefing> {
  const base = buildUnifiedBriefing(input)
  if (!input.summarize) return base
  try {
    const raw = await input.summarize(base)
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const cleaned = scrubBriefingText(raw.split(/\r?\n/)[0] ?? raw)
      if (cleaned.length > 0) {
        return { ...base, summaryLine: cleaned }
      }
    }
  } catch {
    // Grounded deterministic summary remains in place if optional LLM summarizer fails.
  }
  return base
}

export function ensureUnifiedBriefingsSchema(db: DatabaseSync): void {
  ensureUnifiedBriefingsSchemaMigration(db)
}
