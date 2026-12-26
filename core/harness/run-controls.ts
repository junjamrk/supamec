import { ensureBrainMemoryControlsSchema } from '../storage/migrations/100-brain-memory-controls.ts'
import type { HarnessRun, HarnessSession } from './schema.ts'
import type { HarnessCoreState } from './types.ts'

export interface RunControlRecord {
  runId: string
  owner: string
  paused: boolean
  pauseReason: string
  budgetCeilingUsd: number | null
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
      budgetCeilingUsd: null, updatedAt: now,
    }
  }
  ensureBrainMemoryControlsSchema(db)
  const row = db.prepare('SELECT * FROM harness_run_controls WHERE run_id = ?').get(run.runId) as Record<string, unknown> | undefined
  if (!row) {
    return {
      runId: run.runId, owner: run.owner, paused: false, pauseReason: '',
      budgetCeilingUsd: null, updatedAt: now,
    }
  }
  return {
    runId: String(row.run_id),
    owner: String(row.owner),
    paused: Number(row.paused ?? 0) === 1,
    pauseReason: String(row.pause_reason ?? ''),
    budgetCeilingUsd: row.budget_ceiling_usd == null ? null : Number(row.budget_ceiling_usd),
    updatedAt: Number(row.updated_at ?? now),
  }
}

export function saveRunControlPatch(
  core: HarnessCoreState,
  run: Pick<HarnessRun, 'runId' | 'owner'>,
  patch: Partial<Pick<RunControlRecord, 'paused' | 'pauseReason' | 'budgetCeilingUsd'>>,
): RunControlRecord {
  const db = getStoreDb(core)
  const now = core.nowMs()
  const cur = getRunControlRecord(core, run)
  const next: RunControlRecord = {
    ...cur,
    ...(patch.paused !== undefined ? { paused: patch.paused } : {}),
    ...(patch.pauseReason !== undefined ? { pauseReason: patch.pauseReason } : {}),
    ...(patch.budgetCeilingUsd !== undefined ? { budgetCeilingUsd: patch.budgetCeilingUsd } : {}),
    updatedAt: now,
  }
  if (db) {
    ensureBrainMemoryControlsSchema(db)
    db.prepare(`
      INSERT INTO harness_run_controls(
        run_id, owner, paused, pause_reason, budget_ceiling_usd, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        paused = excluded.paused,
        pause_reason = excluded.pause_reason,
        budget_ceiling_usd = excluded.budget_ceiling_usd,
        updated_at = excluded.updated_at
    `).run(
      next.runId, next.owner, next.paused ? 1 : 0, next.pauseReason,
      next.budgetCeilingUsd, now,
    )
  }
  return next
}

export function isHarnessRunPaused(core: HarnessCoreState, runId: string): boolean {
  const run = core.store.getRun(runId)
  if (!run || run.state === 'stopped' || run.outboxFrozen) return false
  return getRunControlRecord(core, run).paused
}

/**
 * How many tokens a dollar limit allows when the agent reports no price. It only decides when to stop.
 * It is never shown as a cost, because nobody knows what those tokens cost.
 */
const UNPRICED_TOKENS_PER_USD = 333_000

/**
 * What was sent for the first time or written. An agent reads its whole context again at every step, so a sum with
 * the re-reads grows with the number of steps rather than with the work, and says nothing about a limit.
 */
export function spentTokens(s: { usedTokens: number; cachedInputTokens?: number | null }): number {
  return Math.max(0, s.usedTokens - (s.cachedInputTokens ?? 0))
}

/** The price the agent or provider reported, or null when it used tokens and reported none. */
export function reportedCostUsd(s: Pick<HarnessSession, 'costUsd' | 'usedTokens'>): number | null {
  const cost = Number(s.costUsd ?? 0)
  if (Number.isFinite(cost) && cost > 0) return cost
  return s.usedTokens > 0 ? null : 0
}

export interface RunCosts {
  /** Sum of reported prices, or null when tokens were used and no price was reported at all. */
  actualCostUsd: number | null
  /** Tokens whose price nobody reported. They come on top of `actualCostUsd`. */
  unpricedTokens: number
  /** Reported cost plus the average reported cost of a helper for each one not finished yet. Null without that basis. */
  projectedCostUsd: number | null
  budgetCeilingUsd: number | null
  /** The token limit standing in for the dollar limit while some tokens have no price. */
  unpricedTokenLimit: number | null
  budgetExceeded: boolean
}

const usd = (value: number) => Number(value.toFixed(6))

export function computeRunCosts(core: HarnessCoreState, run: HarnessRun, sessions?: readonly HarnessSession[]): RunCosts {
  const list = sessions ?? core.store.listSessions({ runId: run.runId })
  const { budgetCeilingUsd } = getRunControlRecord(core, run)
  let reported = 0
  let unpricedTokens = 0
  for (const s of list) {
    const cost = reportedCostUsd(s)
    if (cost === null) unpricedTokens += s.usedTokens
    else reported += cost
  }
  const reread = list.reduce((sum, s) => sum + (s.cachedInputTokens ?? 0), 0)
  const helpers = list.filter(s => s.depth > 0)
  const finished = helpers.filter(s => s.usedTokens > 0 && s.state !== 'running' && !isPending(core, s))
  const finishedCosts = finished.map(reportedCostUsd)
  const remaining = helpers.filter(s => s.state === 'running' || isPending(core, s)).length
  const average = finishedCosts.length && finishedCosts.every(cost => cost !== null)
    ? finishedCosts.reduce((sum, cost) => sum + cost, 0) / finishedCosts.length : null
  const unpricedTokenLimit = budgetCeilingUsd !== null && unpricedTokens > 0
    ? Math.floor(Math.max(0, budgetCeilingUsd - reported) * UNPRICED_TOKENS_PER_USD) : null
  return {
    actualCostUsd: reported === 0 && unpricedTokens > 0 ? null : usd(reported),
    unpricedTokens,
    projectedCostUsd: average === null || unpricedTokens > 0 ? null : usd(reported + average * remaining),
    budgetCeilingUsd,
    unpricedTokenLimit,
    budgetExceeded:
      (budgetCeilingUsd !== null && reported >= budgetCeilingUsd)
      || (unpricedTokenLimit !== null && unpricedTokens >= unpricedTokenLimit)
      || (run.budgetTokens > 0 && run.usedTokens - reread >= run.budgetTokens),
  }
}

function isPending(core: HarnessCoreState, session: HarnessSession): boolean {
  return core.launchQueue.pending(session.sessionId) !== undefined
}
