import { ensureBrainMemoryControlsSchema } from '../storage/migrations/100-brain-memory-controls.ts'
import type { HarnessRun, HarnessSession } from './schema.ts'
import type { HarnessCoreState } from './types.ts'

export interface RunControlRecord {
  runId: string
  owner: string
  paused: boolean
  pauseReason: string
  budgetCeilingUsd: number | null
  estimatedCostUsd: number
  actualCostUsd: number
  updatedAt: number
}

export function getStoreDb(core: Pick<HarnessCoreState, 'store' | 'appStore'>) {
  const raw = (core.store as unknown as { rawDb?: import('node:sqlite').DatabaseSync; db?: import('node:sqlite').DatabaseSync })
  return raw.rawDb ?? raw.db ?? core.appStore?.rawDb
}

export function getRunControlRecord(core: HarnessCoreState, run: Pick<HarnessRun, 'runId' | 'owner'>): RunControlRecord {
  const db = getStoreDb(core)
  const now = core.nowMs()
  if (!db) {
    return {
      runId: run.runId, owner: run.owner, paused: false, pauseReason: '',
      budgetCeilingUsd: null, estimatedCostUsd: 0, actualCostUsd: 0, updatedAt: now,
    }
  }
  ensureBrainMemoryControlsSchema(db)
  const row = db.prepare('SELECT * FROM harness_run_controls WHERE run_id = ?').get(run.runId) as Record<string, unknown> | undefined
  if (!row) {
    return {
      runId: run.runId, owner: run.owner, paused: false, pauseReason: '',
      budgetCeilingUsd: null, estimatedCostUsd: 0, actualCostUsd: 0, updatedAt: now,
    }
  }
  return {
    runId: String(row.run_id),
    owner: String(row.owner),
    paused: Number(row.paused ?? 0) === 1,
    pauseReason: String(row.pause_reason ?? ''),
    budgetCeilingUsd: row.budget_ceiling_usd == null ? null : Number(row.budget_ceiling_usd),
    estimatedCostUsd: Number(row.estimated_cost_usd ?? 0),
    actualCostUsd: Number(row.actual_cost_usd ?? 0),
    updatedAt: Number(row.updated_at ?? now),
  }
}

export function saveRunControlPatch(
  core: HarnessCoreState,
  run: Pick<HarnessRun, 'runId' | 'owner'>,
  patch: Partial<Pick<RunControlRecord, 'paused' | 'pauseReason' | 'budgetCeilingUsd' | 'estimatedCostUsd' | 'actualCostUsd'>>,
): RunControlRecord {
  const db = getStoreDb(core)
  const now = core.nowMs()
  const cur = getRunControlRecord(core, run)
  const next: RunControlRecord = {
    ...cur,
    ...(patch.paused !== undefined ? { paused: patch.paused } : {}),
    ...(patch.pauseReason !== undefined ? { pauseReason: patch.pauseReason } : {}),
    ...(patch.budgetCeilingUsd !== undefined ? { budgetCeilingUsd: patch.budgetCeilingUsd } : {}),
    ...(patch.estimatedCostUsd !== undefined ? { estimatedCostUsd: patch.estimatedCostUsd } : {}),
    ...(patch.actualCostUsd !== undefined ? { actualCostUsd: patch.actualCostUsd } : {}),
    updatedAt: now,
  }
  if (db) {
    ensureBrainMemoryControlsSchema(db)
    db.prepare(`
      INSERT INTO harness_run_controls(
        run_id, owner, paused, pause_reason, budget_ceiling_usd, estimated_cost_usd, actual_cost_usd, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        paused = excluded.paused,
        pause_reason = excluded.pause_reason,
        budget_ceiling_usd = excluded.budget_ceiling_usd,
        estimated_cost_usd = excluded.estimated_cost_usd,
        actual_cost_usd = excluded.actual_cost_usd,
        updated_at = excluded.updated_at
    `).run(
      next.runId, next.owner, next.paused ? 1 : 0, next.pauseReason,
      next.budgetCeilingUsd, next.estimatedCostUsd, next.actualCostUsd, now,
    )
  }
  return next
}

export function isHarnessRunPaused(core: HarnessCoreState, runId: string): boolean {
  const run = core.store.getRun(runId)
  if (!run || run.state === 'stopped' || run.outboxFrozen) return false
  return getRunControlRecord(core, run).paused
}

export function sessionEffectiveCostUsd(s: Pick<HarnessSession, 'costUsd' | 'usedTokens'>): number {
  const sCost = Number(s.costUsd ?? 0)
  if (Number.isFinite(sCost) && sCost > 0) return sCost
  if (s.usedTokens > 0) return (s.usedTokens / 1_000_000) * 3.0
  return 0
}

export function computeRunCosts(core: HarnessCoreState, run: HarnessRun, sessions?: readonly HarnessSession[]) {
  const list = sessions ?? core.store.listSessions({ runId: run.runId })
  const ctrl = getRunControlRecord(core, run)
  let effectiveActualUsd = 0
  for (const s of list) {
    effectiveActualUsd += sessionEffectiveCostUsd(s)
  }
  const actualCostUsd = Number(effectiveActualUsd.toFixed(6))
  const plannedHelpers = Math.max(1, list.filter(s => s.depth > 0).length)
  const budgetEstimate = run.budgetTokens > 0
    ? Math.min((run.budgetTokens / 1_000_000) * 3.0, plannedHelpers * 0.05)
    : plannedHelpers * 0.02
  const estimatedCostUsd = Number(Math.max(actualCostUsd, ctrl.estimatedCostUsd || budgetEstimate).toFixed(6))
  const budgetExceeded =
    (ctrl.budgetCeilingUsd !== null && ctrl.budgetCeilingUsd > 0 && actualCostUsd >= ctrl.budgetCeilingUsd)
    || (run.budgetTokens > 0 && run.usedTokens >= run.budgetTokens)
  return {
    actualCostUsd,
    estimatedCostUsd,
    budgetCeilingUsd: ctrl.budgetCeilingUsd,
    budgetExceeded,
  }
}
