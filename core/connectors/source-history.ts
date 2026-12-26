import type { DatabaseSync } from 'node:sqlite'
import type { InitialHistoryScanBudget } from './declarative-source-schema.ts'

export interface ResolvedHistoryBounds {
  readonly declaredRowExists: boolean
  readonly resolvedSourceId: string
  readonly status: 'none' | 'pending' | 'approved' | 'declined' | 'completed'
  readonly skipBackfill: boolean
  readonly maxLookbackMs?: number
  readonly maxItems?: number
  readonly remainingItems?: number | null
  readonly baselineAtMs?: number | null
  readonly grantVersion?: string | null
}

type DeclaredLookupRow = {
  source_id: string
  trusted: number
  local_only: number
  history_consent_status?: string
  history_budget_json?: string | null
  history_remaining_items?: number | null
  history_baseline_at_ms?: number | null
  history_grant_version?: string | null
}

export function lookupDeclaredRow(
  db: DatabaseSync,
  owner: string,
  sourceId: string,
  canonicalSourceId?: string,
): DeclaredLookupRow | undefined {
  const hasTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='declared_sources'").get(),
  )
  if (!hasTable) return undefined
  const cols = `source_id, trusted, local_only, history_consent_status, history_budget_json,
    history_remaining_items, history_baseline_at_ms, history_grant_version`
  const byId = (id: string) => db.prepare(
    `SELECT ${cols} FROM declared_sources WHERE owner = ? AND source_id = ?`,
  ).get(owner, id) as DeclaredLookupRow | undefined

  const direct = (canonicalSourceId && canonicalSourceId !== sourceId ? byId(canonicalSourceId) : undefined) ?? byId(sourceId)
  if (direct) return direct

  const platformPrefix = sourceId.split(/[-.]/u)[0]?.trim()
  if (!platformPrefix) return undefined
  const candidates = db.prepare(`
    SELECT ${cols} FROM declared_sources
    WHERE owner = ? AND origin = 'builtin' AND json_extract(declaration_json, '$.platform') = ?
    LIMIT 2
  `).all(owner, platformPrefix) as DeclaredLookupRow[]
  return candidates.length === 1 ? candidates[0] : undefined
}

/**
 * Resolve persisted B6 initial history consent, grant-bound baseline, and cross-stream remaining item cap (#1/#2/#8).
 * Pending consent ALWAYS defaults to live-only (`skipBackfill: true`) unless a budget explicitly sets
 * `requiresExplicitOwnerConsent: false`!
 */
export function resolveDeclaredHistoryBounds(
  db: DatabaseSync,
  owner: string,
  sourceId: string,
  canonicalSourceId?: string,
): ResolvedHistoryBounds {
  const row = lookupDeclaredRow(db, owner, sourceId, canonicalSourceId)
  if (!row) {
    return {
      declaredRowExists: false,
      resolvedSourceId: canonicalSourceId ?? sourceId,
      status: 'none',
      skipBackfill: false,
    }
  }

  const status = String(row.history_consent_status ?? 'pending') as ResolvedHistoryBounds['status']
  let budget: InitialHistoryScanBudget | null = null
  if (row.history_budget_json) {
    try { budget = JSON.parse(String(row.history_budget_json)) as InitialHistoryScanBudget } catch { budget = null }
  }
  const baselineAtMs = row.history_baseline_at_ms == null ? null : Number(row.history_baseline_at_ms)
  const grantVersion = row.history_grant_version == null ? null : String(row.history_grant_version)

  if (status === 'declined') {
    return {
      declaredRowExists: true,
      resolvedSourceId: String(row.source_id),
      status: 'declined',
      skipBackfill: true,
      baselineAtMs,
      grantVersion,
    }
  }
  if (status === 'pending' && budget?.requiresExplicitOwnerConsent !== false) {
    return {
      declaredRowExists: true,
      resolvedSourceId: String(row.source_id),
      status: 'pending',
      skipBackfill: true,
      baselineAtMs,
      grantVersion,
    }
  }
  const remainingItems = row.history_remaining_items == null
    ? (budget ? Math.max(1, budget.maxItems) : null)
    : Math.max(0, Number(row.history_remaining_items))
  return {
    declaredRowExists: true,
    resolvedSourceId: String(row.source_id),
    status,
    skipBackfill: false,
    ...(budget ? { maxLookbackMs: Math.max(1, budget.maxLookbackDays) * 86_400_000, maxItems: Math.max(1, budget.maxItems) } : {}),
    remainingItems,
    baselineAtMs,
    grantVersion,
  }
}

/**
 * Reset grant-bound history consent & baseline whenever `grantVersion` changes on account switch (#137),
 * or stamp `history_grant_version` on first connect so future account switches are detected.
 */
export function syncSourceHistoryGrantVersion(
  db: DatabaseSync,
  owner: string,
  sourceId: string,
  canonicalSourceId: string | undefined,
  grantVersion: string | undefined,
  nowMs: number,
): void {
  if (!grantVersion) return
  const row = lookupDeclaredRow(db, owner, sourceId, canonicalSourceId)
  if (!row) return
  if (row.history_grant_version && row.history_grant_version !== grantVersion) {
    db.prepare(`
      UPDATE declared_sources
      SET history_consent_status = 'pending',
          history_remaining_items = NULL,
          history_baseline_at_ms = NULL,
          history_grant_version = ?,
          updated_at_ms = ?
      WHERE owner = ? AND source_id = ?
    `).run(grantVersion, nowMs, owner, row.source_id)
  } else if (!row.history_grant_version) {
    db.prepare(`
      UPDATE declared_sources
      SET history_grant_version = ?, updated_at_ms = ?
      WHERE owner = ? AND source_id = ?
    `).run(grantVersion, nowMs, owner, row.source_id)
  }
}

export function recordSourceHistoryBaseline(
  db: DatabaseSync,
  owner: string,
  resolvedSourceId: string,
  baselineAtMs: number,
  grantVersion: string | undefined,
  nowMs: number,
): void {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='declared_sources'").get()) return
  db.prepare(`
    UPDATE declared_sources
    SET history_baseline_at_ms = CASE
          WHEN history_grant_version IS NOT NULL AND ? IS NOT NULL AND history_grant_version <> ? THEN ?
          ELSE COALESCE(history_baseline_at_ms, ?)
        END,
        history_grant_version = COALESCE(?, history_grant_version),
        updated_at_ms = ?
    WHERE owner = ? AND source_id = ?
  `).run(grantVersion ?? null, grantVersion ?? null, baselineAtMs, baselineAtMs, grantVersion ?? null, nowMs, owner, resolvedSourceId)
}

export function consumeSourceHistoryBudget(
  db: DatabaseSync,
  owner: string,
  resolvedSourceId: string,
  consumedCount: number,
  fallbackMaxItems: number,
  nowMs: number,
): number {
  if (consumedCount <= 0 || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='declared_sources'").get()) {
    return fallbackMaxItems
  }
  db.prepare(`
    UPDATE declared_sources
    SET history_remaining_items = MAX(0, COALESCE(history_remaining_items, ?) - ?),
        updated_at_ms = ?
    WHERE owner = ? AND source_id = ?
  `).run(fallbackMaxItems, consumedCount, nowMs, owner, resolvedSourceId)
  const row = db.prepare('SELECT history_remaining_items FROM declared_sources WHERE owner = ? AND source_id = ?')
    .get(owner, resolvedSourceId) as { history_remaining_items?: number | null } | undefined
  return row?.history_remaining_items == null ? 0 : Math.max(0, Number(row.history_remaining_items))
}

export function markSourceHistoryCompleted(
  db: DatabaseSync,
  owner: string,
  resolvedSourceId: string,
  capUntilMs: number,
  grantVersion: string | undefined,
  nowMs: number,
): void {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='declared_sources'").get()) return
  db.prepare(`
    UPDATE declared_sources
    SET history_consent_status = CASE WHEN history_consent_status = 'approved' THEN 'completed' ELSE history_consent_status END,
        history_baseline_at_ms = MAX(COALESCE(history_baseline_at_ms, 0), ?),
        history_grant_version = COALESCE(?, history_grant_version),
        updated_at_ms = ?
    WHERE owner = ? AND source_id = ?
  `).run(capUntilMs, grantVersion ?? null, nowMs, owner, resolvedSourceId)
}
