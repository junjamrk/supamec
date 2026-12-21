import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { formatDayUtcOrZoned } from './routine-evaluators.ts'
import { matchesRoutineEvent } from './scheduler/events.ts'
import {
  CHECKIN_AUTO_PARK_MS,
  CHECKIN_FAILURE_COOLDOWN_MS,
  CHECKIN_IDLE_THRESHOLD_MS,
  CHECKIN_MIN_INTERVAL_MS,
  DAILY_CHECKIN_ALLOWED_TOOLS,
  ensureRoutinesAndAttentionSchema,
  SLA_DRAFT_REMINDER_OVERDUE_MS,
  SLA_SOFT_WINDOW_MS,
  type AutomationDispatchResult,
  type DailyCheckinItem,
  type DailyCheckinOutcome,
  type DailyCheckinTool,
  type RoutineRecord,
  type SlaCandidateItem,
  type SlaEscalationResult,
  type SlaEscalationStep,
  type SlaEscalationTone,
  type UpdateRoutineInput,
} from './routine-types.ts'
import type { UnifiedLoopLedger } from './unified-loops.ts'

export interface RoutineScanHost {
  db: DatabaseSync
  loops: UnifiedLoopLedger
  collectSlaCandidates(owner: string): SlaCandidateItem[]
  listRoutines(owner: string, opts?: { kind?: RoutineRecord['kind']; state?: RoutineRecord['state'] }): RoutineRecord[]
  updateRoutine(routineId: string, patch: UpdateRoutineInput): RoutineRecord | null
  recordSuccess(routineId: string, at?: number): RoutineRecord | null
  trigger?: (routine: RoutineRecord, key: string) => Promise<AutomationDispatchResult>
}

function resolveSlaStep(dueAtMs: number, nowMs: number): { step: SlaEscalationStep; tone: SlaEscalationTone } | null {
  const remainingMs = dueAtMs - nowMs
  if (remainingMs > SLA_SOFT_WINDOW_MS) {
    return null
  }
  if (remainingMs > 0) {
    return { step: 'T-2h', tone: 'soft' }
  }
  const overdueMs = nowMs - dueAtMs
  if (overdueMs < SLA_DRAFT_REMINDER_OVERDUE_MS) {
    return { step: 'T', tone: 'standard' }
  }
  return { step: 'T+24h', tone: 'draft_reminder' }
}

function hasSlaEscalationRecorded(db: DatabaseSync, owner: string, scopeKey: string): boolean {
  const row = db
    .prepare('SELECT 1 FROM attention_ledger WHERE owner = ? AND scope_key = ? LIMIT 1')
    .get(owner, scopeKey)
  return Boolean(row)
}

export function deadlineAtRisk(loops: UnifiedLoopLedger, owner: string, escalation: SlaEscalationResult) {
  if (!escalation.emitted || escalation.suppressedBy?.length) return
  if (escalation.channel !== 'decide' && escalation.channel !== 'interrupt') return
  const loop = escalation.source === 'open_loop' ? loops.getUnifiedLoop(escalation.itemId)
    : escalation.source === 'funnel_candidate' && escalation.itemId.startsWith('fc:')
      ? loops.candidateRecord(owner, escalation.itemId.slice(3)) : undefined
  if (!loop || loop.owner !== owner || loop.unifiedState !== 'pending_me' || loop.direction !== 'i_owe' ||
      loop.supersededById || loop.slaDueAt !== Date.parse(escalation.dueAtIso) ||
      (loop.confidence && loop.confidence !== 'high') || (loop.tier && loop.tier !== 'L1')) return
  if (loop.kind === 'candidate' && loop.tier === 'L1' && loop.confidence === 'high' &&
      loop.metadata.sourceKind === 'recognized_card') return loop
  if (['commitment', 'obligation', 'question', 'follow_up'].includes(loop.kind)) return loop
}

export async function runSlaDueScanFlow(
  host: RoutineScanHost,
  owner: string,
  nowMs: number,
  opts: {
    extraItems?: readonly SlaCandidateItem[]
    timeZone?: string
    interruptPerWorkday?: number
    enforceCalibration?: boolean
    isExplicitUrgentSla?: (item: SlaCandidateItem) => boolean
    onEscalate?: (escalation: SlaEscalationResult) => Promise<void> | void
  } = {},
): Promise<SlaEscalationResult[]> {
  ensureRoutinesAndAttentionSchema(host.db)
  const items = [...host.collectSlaCandidates(owner), ...(opts.extraItems ?? [])]
  const results: SlaEscalationResult[] = []
  const day = formatDayUtcOrZoned(nowMs, opts.timeZone)
  const quotaCap = Math.max(0, opts.interruptPerWorkday ?? 8)

  for (const item of items) {
    const resolved = resolveSlaStep(item.dueAtMs, nowMs)
    if (!resolved) continue
    const scopeKey = `sla:${item.itemId}:${resolved.step}`
    const alreadyEmitted = hasSlaEscalationRecorded(host.db, owner, scopeKey)
    const dueAtIso = new Date(item.dueAtMs).toISOString()

    const draftReminderText =
      resolved.step === 'T+24h'
        ? `【跟进提醒草稿】关于「${item.title}」（原定 ${dueAtIso} 到期，已超时 24h+），方便同步一下当前进展吗？`
        : undefined

    let ledgerKind: 'coalesced_digest' | 'interrupt' = 'coalesced_digest'
    let channel: 'digest' | 'decide' | 'interrupt' =
      resolved.step === 'T-2h' ? 'digest' : 'decide'
    const suppressedBy: string[] = []

    if (resolved.step === 'T+24h' && opts.isExplicitUrgentSla?.(item) === true) {
      const usedRow = host.db
        .prepare(
          `SELECT COUNT(*) AS count FROM attention_ledger
           WHERE owner = ? AND day = ? AND kind = 'interrupt'
             AND coalesce(json_extract(payload_json, '$.isP0'), 0) != 1`,
        )
        .get(owner, day) as { count?: number } | undefined
      const used = Number(usedRow?.count ?? 0)
      if (used >= quotaCap) {
        suppressedBy.push('daily_quota')
        channel = 'digest'
      } else if (opts.enforceCalibration === true) {
        const calRow = host.db
          .prepare(
            `SELECT COUNT(*) AS total,
                    SUM(CASE WHEN json_extract(payload_json, '$.positive') = 1 THEN 1 ELSE 0 END) AS positive
             FROM attention_ledger
             WHERE owner = ? AND kind = 'calibration_sample'`,
          )
          .get(owner) as { total?: number; positive?: number | null } | undefined
        const total = Number(calRow?.total ?? 0)
        const pos = Number(calRow?.positive ?? 0)
        if (total < 10 || pos / total < 0.8) {
          suppressedBy.push('calibration_gate')
          channel = 'digest'
        } else {
          ledgerKind = 'interrupt'
          channel = 'interrupt'
        }
      } else {
        ledgerKind = 'interrupt'
        channel = 'interrupt'
      }
    }

    const escalation: SlaEscalationResult = {
      itemId: item.itemId,
      source: item.source,
      title: item.title,
      step: resolved.step,
      tone: resolved.tone,
      dueAtIso,
      emitted: !alreadyEmitted,
      channel,
      ...(suppressedBy.length > 0 ? { suppressedBy } : {}),
      ...(draftReminderText !== undefined ? { draftReminderText } : {}),
    }

    if (!alreadyEmitted) {
      const entryId = `sla_${createHash('sha256').update(`${owner}|${scopeKey}`).digest('hex').slice(0, 20)}`
      host.db
        .prepare(
          `INSERT OR IGNORE INTO attention_ledger (
            entry_id, owner, day, kind, scope_key, channel, delivery, score, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
        )
        .run(
          entryId,
          owner,
          day,
          ledgerKind,
          scopeKey,
          channel,
          JSON.stringify({
            itemId: item.itemId,
            source: item.source,
            title: item.title,
            step: resolved.step,
            tone: resolved.tone,
            dueAtIso,
            ...(draftReminderText ? { draftReminderText } : {}),
          }),
          nowMs,
        )
      await opts.onEscalate?.(escalation)
      if (host.trigger) {
        for (const routine of host.listRoutines(owner, { kind: 'sla_due', state: 'active' })) {
          if (!routine.plan || !matchesRoutineEvent({ kind: 'event', match: routine.match }, {
            kind: 'sla_due', source: item.source, category: resolved.step, text: item.title,
            stream: item.stream ?? undefined, sender: item.counterparty ?? undefined,
          })) continue
          await host.trigger(routine, scopeKey)
        }
      }
    }

    results.push(escalation)
  }

  return results
}

type CheckinResult = { tool: DailyCheckinTool; message?: string } | { unavailable: string }

export async function runDailyCheckinItemsFlow(
  host: RoutineScanHost,
  owner: string,
  nowMs: number,
  opts: {
    items?: readonly DailyCheckinItem[]
    pending?: (item: DailyCheckinItem) => boolean
    pendingOnly?: boolean
    isBusy?: boolean
    deliverToInbox?: boolean
    onDeliverInbox?: (outcome: DailyCheckinOutcome) => Promise<void> | void
    evaluateCheckin?: (args: {
      item: DailyCheckinItem
      allowedTools: readonly DailyCheckinTool[]
    }) => Promise<CheckinResult> | CheckinResult
  },
): Promise<DailyCheckinOutcome[]> {
  const dbRoutines = host.listRoutines(owner, { kind: 'daily_checkin', state: 'active' })
  const byId = new Map(dbRoutines.map(r => [r.routineId, r]))
  const items: DailyCheckinItem[] = [
    ...(opts.items ?? []),
    ...dbRoutines
      .filter((r) => !(opts.items ?? []).some((i) => i.routineId === r.routineId))
      .map((r) => ({
        itemId: r.routineId,
        routineId: r.routineId,
        title: r.title,
        idleSinceMs: r.lastRunAt ?? r.createdAt,
        lastCheckedAtMs: r.lastRunAt,
        lastFailureAtMs: r.lastFailureAt,
      })),
  ]

  const outcomes: DailyCheckinOutcome[] = []

  for (const item of items) {
    const routine = item.routineId ? byId.get(item.routineId) : undefined
    if (item.routineId && !routine) continue
    const pending = !routine?.plan && opts.pending?.(item)
    if (opts.pendingOnly && !pending) continue
    const idleMs = nowMs - item.idleSinceMs
    if (idleMs < CHECKIN_IDLE_THRESHOLD_MS) {
      outcomes.push({
        itemId: item.itemId,
        ...(item.routineId ? { routineId: item.routineId } : {}),
        action: 'skipped',
        reason: 'idle_under_12h',
        allowedTools: DAILY_CHECKIN_ALLOWED_TOOLS,
      })
      continue
    }

    if (!pending && idleMs >= CHECKIN_AUTO_PARK_MS) {
      if (item.routineId) {
        host.updateRoutine(item.routineId, { state: 'parked', nowMs })
      }
      outcomes.push({
        itemId: item.itemId,
        ...(item.routineId ? { routineId: item.routineId } : {}),
        action: 'parked',
        reason: 'auto_parked_at_14d_idle',
        allowedTools: DAILY_CHECKIN_ALLOWED_TOOLS,
      })
      continue
    }

    if (opts.isBusy) {
      outcomes.push({
        itemId: item.itemId,
        ...(item.routineId ? { routineId: item.routineId } : {}),
        action: 'skipped',
        reason: 'owner_busy',
        allowedTools: DAILY_CHECKIN_ALLOWED_TOOLS,
      })
      continue
    }

    if (item.lastCheckedAtMs != null && nowMs - item.lastCheckedAtMs < CHECKIN_MIN_INTERVAL_MS) {
      outcomes.push({
        itemId: item.itemId,
        ...(item.routineId ? { routineId: item.routineId } : {}),
        action: 'skipped',
        reason: 'checked_within_24h',
        allowedTools: DAILY_CHECKIN_ALLOWED_TOOLS,
      })
      continue
    }

    if (item.lastFailureAtMs != null && nowMs - item.lastFailureAtMs < CHECKIN_FAILURE_COOLDOWN_MS) {
      outcomes.push({
        itemId: item.itemId,
        ...(item.routineId ? { routineId: item.routineId } : {}),
        action: 'skipped',
        reason: 'failed_within_7d',
        allowedTools: DAILY_CHECKIN_ALLOWED_TOOLS,
      })
      continue
    }

    if (routine?.plan) {
      const key = 'checkin:' + formatDayUtcOrZoned(nowMs, routine.match?.timeZone)
      const dispatch = await host.trigger?.(routine, key)
      outcomes.push({
        itemId: item.itemId, routineId: routine.routineId, allowedTools: DAILY_CHECKIN_ALLOWED_TOOLS,
        action: dispatch && 'run' in dispatch ? dispatch.run.state : 'skipped',
        reason: dispatch?.executed ? 'automation' : dispatch?.skippedReason ?? 'executor_unavailable',
      })
      continue
    }
    const evalResult = opts.evaluateCheckin
      ? await opts.evaluateCheckin({ item, allowedTools: DAILY_CHECKIN_ALLOWED_TOOLS })
      : { unavailable: 'no_reading_source' }

    if ('unavailable' in evalResult) {
      outcomes.push({
        itemId: item.itemId, ...(item.routineId ? { routineId: item.routineId } : {}),
        action: 'skipped', reason: evalResult.unavailable, allowedTools: DAILY_CHECKIN_ALLOWED_TOOLS,
      })
      continue
    }

    const selectedTool: DailyCheckinTool =
      evalResult.tool === 'ask_user' ? 'ask_user' : 'NO_RESPONSE'

    if (item.routineId) {
      host.recordSuccess(item.routineId, nowMs)
    }

    if (selectedTool === 'ask_user' && evalResult.message?.trim()) {
      const message = evalResult.message.trim()
      let deliveredToInbox = false
      const outcome: DailyCheckinOutcome = {
        itemId: item.itemId,
        ...(item.routineId ? { routineId: item.routineId } : {}),
        action: 'ask_user',
        reason: 'idle_checkin_question',
        allowedTools: DAILY_CHECKIN_ALLOWED_TOOLS,
        message,
      }
      if (opts.onDeliverInbox) {
        await opts.onDeliverInbox(outcome)
        deliveredToInbox = true
      } else if (opts.deliverToInbox !== false) {
        const candId = `chk_${createHash('sha256').update(`${owner}|${item.itemId}|${formatDayUtcOrZoned(nowMs)}`).digest('hex').slice(0, 16)}`
        host.loops.upsertRecord({
          loopId: candId, owner, stream: item.stream ?? `checkin:${item.itemId}`, dedupeKey: `cand:${candId}`,
          state: 'pending_me', unifiedState: 'pending_me', kind: 'candidate', direction: 'i_owe',
          title: item.title, summary: '每日静置跟进询问', sourceQuote: message.slice(0, 240),
          entityKey: item.itemId, entityKeys: [item.itemId], tier: 'L2', confidence: 'medium', urgency: 'today',
          originSource: 'funnel_candidates', originId: candId, nowMs,
          metadata: { candidateState: 'open', sourceKind: 'recognized_card', template: 'daily_checkin', reason: '每日静置跟进询问', evidence: [], occurredAt: new Date(nowMs).toISOString(), rawDueAt: null },
        })
        deliveredToInbox = true
      }
      outcomes.push({ ...outcome, deliveredToInbox })
    } else {
      outcomes.push({
        itemId: item.itemId,
        ...(item.routineId ? { routineId: item.routineId } : {}),
        action: 'no_response',
        reason: 'no_response_collapsed',
        allowedTools: DAILY_CHECKIN_ALLOWED_TOOLS,
      })
    }
  }

  return outcomes
}
