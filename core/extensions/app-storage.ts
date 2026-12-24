import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AppPermissionManifest, DirectoryAppManifest } from '../contracts/plan-to-nine.ts'
import { ensureAppHostStorageSchema } from '../storage/migrations/101-app-host-storage.ts'
import { normalizePermissions, parseDirectoryAppManifest } from './directory-app-manifest.ts'

export const MAX_KV_VALUE_BYTES = 64 * 1024
export const MAX_KV_APP_TOTAL_BYTES = 4 * 1024 * 1024
export const MAX_KV_KEY_LENGTH = 256

export interface InstalledDirectoryAppRecord {
  readonly owner: string
  readonly appId: string
  readonly installationId: string
  readonly provenance: DirectoryAppManifest['provenance']
  readonly directoryPath: string
  readonly version: string
  readonly snapshotSha256: string
  readonly approvedPermissions: AppPermissionManifest
  readonly manifest: DirectoryAppManifest
  readonly enabled: boolean
  readonly publisherKeyId: string | null
  readonly revision: number
  readonly crashCount: number
  readonly disabledReason: string | null
  readonly createdAt: number
  readonly updatedAt: number
}

export interface AppPermissionRequestRecord {
  readonly grantId: string
  readonly owner: string
  readonly appId: string
  readonly requested: Partial<AppPermissionManifest>
  readonly reason: string
  readonly status: 'pending' | 'approved' | 'denied'
  readonly stagedSnapshotSha256: string | null
  readonly stagedDir: string | null
  readonly decidedAt: number | null
  readonly createdAt: number
}

export type AppActionLedgerOutcome =
  | 'executed'
  | 'scheduled_auto_undo'
  | 'pending_owner_approval'
  | 'executing'
  | 'denied'

export interface AppActionLedgerEntry {
  readonly actionLogId: string
  readonly owner: string
  readonly appId: string
  readonly actionId: string
  readonly caller: 'app_ui' | 'chief' | 'app_worker'
  readonly outcome: AppActionLedgerOutcome
  readonly simulatedPaper: boolean
  readonly involvesMoney: boolean
  readonly currency: string | null
  readonly amount: number | null
  readonly day: string
  readonly outboundIntentId: string | null
  readonly undoDeadlineMs: number | null
  readonly installationId: string | null
  readonly snapshotSha256: string | null
  readonly args: Record<string, unknown>
  readonly result: unknown
  readonly createdAt: number
}

export interface AppRegistrySourceRecord {
  readonly registryId: string
  readonly owner: string
  readonly name: string
  readonly url: string
  readonly publicKeyPem: string
  readonly enabled: boolean
  readonly cachedCatalogJson: string | null
  readonly fetchedAt: number | null
  readonly updatedAt: number
}

function validateKey(key: string): string {
  const trimmed = key.trim()
  if (!trimmed || trimmed.length > MAX_KV_KEY_LENGTH) {
    throw new Error(`Invalid storage key length (must be 1..${MAX_KV_KEY_LENGTH})`)
  }
  return trimmed
}

function escapeLikePrefix(prefix: string): string {
  return prefix.replace(/[\\%_]/g, (c) => '\\' + c) + '%'
}

export class AppHostStorage {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
    ensureAppHostStorageSchema(db)
  }

  get rawDb(): DatabaseSync {
    return this.db
  }

  // ---- Per-app isolated KV storage (H3) ----

  kvGet<T = unknown>(owner: string, appId: string, key: string): T | null {
    const cleanKey = validateKey(key)
    const row = this.db
      .prepare('SELECT value_json FROM app_kv_storage WHERE owner = ? AND app_id = ? AND key = ?')
      .get(owner, appId, cleanKey) as { value_json: string } | undefined
    if (!row) return null
    return JSON.parse(row.value_json) as T
  }

  kvSet(owner: string, appId: string, key: string, value: unknown, nowMs = Date.now()): { key: string; byteSize: number; updatedAt: number } {
    const cleanKey = validateKey(key)
    const serialized = JSON.stringify(value === undefined ? null : value)
    const byteSize = Buffer.byteLength(serialized, 'utf8')
    if (byteSize > MAX_KV_VALUE_BYTES) {
      throw new Error(`Storage entry '${cleanKey}' exceeds ${MAX_KV_VALUE_BYTES} byte limit`)
    }
    const existing = this.db
      .prepare('SELECT byte_size FROM app_kv_storage WHERE owner = ? AND app_id = ? AND key = ?')
      .get(owner, appId, cleanKey) as { byte_size: number } | undefined
    const totalRow = this.db
      .prepare('SELECT COALESCE(SUM(byte_size), 0) AS total FROM app_kv_storage WHERE owner = ? AND app_id = ?')
      .get(owner, appId) as { total: number }
    const nextTotal = Number(totalRow.total) - Number(existing?.byte_size ?? 0) + byteSize
    if (nextTotal > MAX_KV_APP_TOTAL_BYTES) {
      throw new Error(`App '${appId}' storage quota exceeded (${MAX_KV_APP_TOTAL_BYTES} bytes)`)
    }
    const ts = Math.trunc(nowMs)
    this.db
      .prepare(`
        INSERT INTO app_kv_storage (owner, app_id, key, value_json, byte_size, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner, app_id, key) DO UPDATE SET
          value_json = excluded.value_json,
          byte_size = excluded.byte_size,
          updated_at = excluded.updated_at
      `)
      .run(owner, appId, cleanKey, serialized, byteSize, ts)
    return { key: cleanKey, byteSize, updatedAt: ts }
  }

  kvDelete(owner: string, appId: string, key: string): boolean {
    const cleanKey = validateKey(key)
    const res = this.db
      .prepare('DELETE FROM app_kv_storage WHERE owner = ? AND app_id = ? AND key = ?')
      .run(owner, appId, cleanKey)
    return Number(res.changes) > 0
  }

  kvList(owner: string, appId: string, prefix?: string, limit = 200): Array<{ key: string; value: unknown; byteSize: number; updatedAt: number }> {
    const bounded = Math.max(1, Math.min(limit, 500))
    const rows = prefix
      ? (this.db
          .prepare(`
            SELECT key, value_json, byte_size, updated_at
            FROM app_kv_storage
            WHERE owner = ? AND app_id = ? AND key LIKE ? ESCAPE '\\'
            ORDER BY key ASC LIMIT ?
          `)
          .all(owner, appId, escapeLikePrefix(prefix), bounded) as Array<{
          key: string
          value_json: string
          byte_size: number
          updated_at: number
        }>)
      : (this.db
          .prepare(`
            SELECT key, value_json, byte_size, updated_at
            FROM app_kv_storage
            WHERE owner = ? AND app_id = ?
            ORDER BY key ASC LIMIT ?
          `)
          .all(owner, appId, bounded) as Array<{
          key: string
          value_json: string
          byte_size: number
          updated_at: number
        }>)
    return rows.map((r) => ({
      key: r.key,
      value: JSON.parse(r.value_json),
      byteSize: Number(r.byte_size),
      updatedAt: Number(r.updated_at),
    }))
  }

  clearAppKv(owner: string, appId: string): void {
    this.db.prepare('DELETE FROM app_kv_storage WHERE owner = ? AND app_id = ?').run(owner, appId)
  }

  // ---- Installed directory apps (H1, H7, H12) ----

  private mapInstallRow(row: Record<string, unknown>): InstalledDirectoryAppRecord {
    return {
      owner: String(row.owner),
      appId: String(row.app_id),
      installationId: String(row.installation_id),
      provenance: String(row.provenance) as DirectoryAppManifest['provenance'],
      directoryPath: String(row.directory_path),
      version: String(row.version),
      snapshotSha256: String(row.snapshot_sha256),
      approvedPermissions: normalizePermissions(JSON.parse(String(row.approved_permissions_json))),
      manifest: parseDirectoryAppManifest(JSON.parse(String(row.manifest_json))),
      enabled: Number(row.enabled) === 1,
      publisherKeyId: row.publisher_key_id == null ? null : String(row.publisher_key_id),
      revision: Number(row.revision),
      crashCount: Number(row.crash_count),
      disabledReason: row.disabled_reason == null ? null : String(row.disabled_reason),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  upsertInstall(input: {
    owner: string
    appId: string
    installationId?: string
    provenance: DirectoryAppManifest['provenance']
    directoryPath: string
    snapshotSha256: string
    approvedPermissions: AppPermissionManifest
    manifest: DirectoryAppManifest
    enabled?: boolean
    publisherKeyId?: string | null
    nowMs?: number
  }): InstalledDirectoryAppRecord {
    const existing = this.getInstall(input.owner, input.appId)
    const now = Math.trunc(input.nowMs ?? Date.now())
    const installationId = existing?.installationId ?? input.installationId ?? randomUUID()
    const revision = existing ? existing.revision + 1 : 1
    const enabled = input.enabled ?? existing?.enabled ?? true
    const createdAt = existing?.createdAt ?? now
    const approvedJson = JSON.stringify(normalizePermissions(input.approvedPermissions))
    const manifestJson = JSON.stringify(input.manifest)

    this.db
      .prepare(`
        INSERT INTO app_directory_installs (
          owner, app_id, installation_id, provenance, directory_path, version,
          snapshot_sha256, approved_permissions_json, manifest_json,
          enabled, publisher_key_id, revision, crash_count, disabled_reason,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner, app_id) DO UPDATE SET
          provenance = excluded.provenance,
          directory_path = excluded.directory_path,
          version = excluded.version,
          snapshot_sha256 = excluded.snapshot_sha256,
          approved_permissions_json = excluded.approved_permissions_json,
          manifest_json = excluded.manifest_json,
          enabled = excluded.enabled,
          publisher_key_id = excluded.publisher_key_id,
          revision = excluded.revision,
          updated_at = excluded.updated_at
      `)
      .run(
        input.owner,
        input.appId,
        installationId,
        input.provenance,
        input.directoryPath,
        input.manifest.version,
        input.snapshotSha256,
        approvedJson,
        manifestJson,
        enabled ? 1 : 0,
        input.publisherKeyId ?? existing?.publisherKeyId ?? null,
        revision,
        existing?.crashCount ?? 0,
        existing?.disabledReason ?? null,
        createdAt,
        now,
      )
    return this.getInstall(input.owner, input.appId)!
  }

  getInstall(owner: string, appId: string): InstalledDirectoryAppRecord | null {
    const row = this.db
      .prepare('SELECT * FROM app_directory_installs WHERE owner = ? AND app_id = ?')
      .get(owner, appId) as Record<string, unknown> | undefined
    return row ? this.mapInstallRow(row) : null
  }

  listInstalls(owner: string): InstalledDirectoryAppRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM app_directory_installs WHERE owner = ? ORDER BY updated_at DESC, app_id ASC')
      .all(owner) as Array<Record<string, unknown>>
    return rows.map((r) => this.mapInstallRow(r))
  }

  setInstallEnabled(owner: string, appId: string, enabled: boolean, disabledReason: string | null = null, nowMs = Date.now()): InstalledDirectoryAppRecord | null {
    this.db
      .prepare(`
        UPDATE app_directory_installs
        SET enabled = ?, disabled_reason = ?, crash_count = CASE WHEN ? = 1 THEN 0 ELSE crash_count END, updated_at = ?
        WHERE owner = ? AND app_id = ?
      `)
      .run(enabled ? 1 : 0, disabledReason, enabled ? 1 : 0, Math.trunc(nowMs), owner, appId)
    return this.getInstall(owner, appId)
  }

  updateInstallPermissions(owner: string, appId: string, permissions: AppPermissionManifest, nowMs = Date.now()): InstalledDirectoryAppRecord | null {
    this.db
      .prepare(`
        UPDATE app_directory_installs
        SET approved_permissions_json = ?, updated_at = ?
        WHERE owner = ? AND app_id = ?
      `)
      .run(JSON.stringify(normalizePermissions(permissions)), Math.trunc(nowMs), owner, appId)
    return this.getInstall(owner, appId)
  }

  recordInstallCrash(owner: string, appId: string, crashCount: number, disabledReason: string | null, nowMs = Date.now()): void {
    this.db
      .prepare(`
        UPDATE app_directory_installs
        SET crash_count = ?, enabled = CASE WHEN ? IS NOT NULL THEN 0 ELSE enabled END, disabled_reason = COALESCE(?, disabled_reason), updated_at = ?
        WHERE owner = ? AND app_id = ?
      `)
      .run(crashCount, disabledReason, disabledReason, Math.trunc(nowMs), owner, appId)
  }

  restoreInstallSnapshot(record: InstalledDirectoryAppRecord): void {
    this.db
      .prepare(`
        INSERT INTO app_directory_installs (
          owner, app_id, installation_id, provenance, directory_path, version,
          snapshot_sha256, approved_permissions_json, manifest_json,
          enabled, publisher_key_id, revision, crash_count, disabled_reason,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner, app_id) DO UPDATE SET
          installation_id = excluded.installation_id,
          provenance = excluded.provenance,
          directory_path = excluded.directory_path,
          version = excluded.version,
          snapshot_sha256 = excluded.snapshot_sha256,
          approved_permissions_json = excluded.approved_permissions_json,
          manifest_json = excluded.manifest_json,
          enabled = excluded.enabled,
          publisher_key_id = excluded.publisher_key_id,
          revision = excluded.revision,
          crash_count = excluded.crash_count,
          disabled_reason = excluded.disabled_reason,
          updated_at = excluded.updated_at
      `)
      .run(
        record.owner, record.appId, record.installationId, record.provenance, record.directoryPath,
        record.version, record.snapshotSha256, JSON.stringify(record.approvedPermissions),
        JSON.stringify(record.manifest), record.enabled ? 1 : 0, record.publisherKeyId,
        record.revision, record.crashCount, record.disabledReason, record.createdAt, record.updatedAt,
      )
  }

  deleteInstall(owner: string, appId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM app_directory_installs WHERE owner = ? AND app_id = ?')
      .run(owner, appId)
    return Number(res.changes) > 0
  }

  // ---- Runtime incremental permission requests (H7) ----

  private mapPermissionRow(r: Record<string, unknown>): AppPermissionRequestRecord {
    return {
      grantId: String(r.grant_id),
      owner: String(r.owner),
      appId: String(r.app_id),
      requested: JSON.parse(String(r.requested_json)) as Partial<AppPermissionManifest>,
      reason: String(r.reason),
      status: String(r.status) as 'pending' | 'approved' | 'denied',
      stagedSnapshotSha256: r.staged_snapshot_sha256 == null ? null : String(r.staged_snapshot_sha256),
      stagedDir: r.staged_dir == null ? null : String(r.staged_dir),
      decidedAt: r.decided_at == null ? null : Number(r.decided_at),
      createdAt: Number(r.created_at),
    }
  }

  createPermissionRequest(input: {
    grantId?: string
    owner: string
    appId: string
    requested: Partial<AppPermissionManifest>
    reason: string
    stagedSnapshotSha256?: string | null
    stagedDir?: string | null
    nowMs?: number
  }): AppPermissionRequestRecord {
    const grantId = input.grantId ?? randomUUID()
    const createdAt = Math.trunc(input.nowMs ?? Date.now())
    this.db
      .prepare(`
        INSERT INTO app_permission_grants (
          grant_id, owner, app_id, requested_json, reason, status,
          staged_snapshot_sha256, staged_dir, decided_at, created_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, NULL, ?)
      `)
      .run(
        grantId,
        input.owner,
        input.appId,
        JSON.stringify(input.requested),
        input.reason,
        input.stagedSnapshotSha256 ?? null,
        input.stagedDir ?? null,
        createdAt,
      )
    return {
      grantId,
      owner: input.owner,
      appId: input.appId,
      requested: input.requested,
      reason: input.reason,
      status: 'pending',
      stagedSnapshotSha256: input.stagedSnapshotSha256 ?? null,
      stagedDir: input.stagedDir ?? null,
      decidedAt: null,
      createdAt,
    }
  }

  listPermissionRequests(owner: string, appId: string, status?: 'pending' | 'approved' | 'denied'): AppPermissionRequestRecord[] {
    const rows = status
      ? (this.db
          .prepare('SELECT * FROM app_permission_grants WHERE owner = ? AND app_id = ? AND status = ? ORDER BY created_at DESC LIMIT 50')
          .all(owner, appId, status) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM app_permission_grants WHERE owner = ? AND app_id = ? ORDER BY created_at DESC LIMIT 50')
          .all(owner, appId) as Array<Record<string, unknown>>)
    return rows.map((r) => this.mapPermissionRow(r))
  }

  getPermissionRequest(owner: string, grantId: string, appId?: string): AppPermissionRequestRecord | null {
    const row = appId
      ? (this.db.prepare('SELECT * FROM app_permission_grants WHERE grant_id = ? AND owner = ? AND app_id = ?').get(grantId, owner, appId) as Record<string, unknown> | undefined)
      : (this.db.prepare('SELECT * FROM app_permission_grants WHERE grant_id = ? AND owner = ?').get(grantId, owner) as Record<string, unknown> | undefined)
    return row ? this.mapPermissionRow(row) : null
  }

  /** Atomically transitions a `pending` grant to `approved` or `denied`; returns `null` if already decided or missing. */
  decidePermissionRequest(
    owner: string,
    grantId: string,
    decision: 'approved' | 'denied',
    nowMs = Date.now(),
    appId?: string,
  ): AppPermissionRequestRecord | null {
    const decidedAt = Math.trunc(nowMs)
    const res = appId
      ? this.db
          .prepare("UPDATE app_permission_grants SET status = ?, decided_at = ? WHERE grant_id = ? AND owner = ? AND app_id = ? AND status = 'pending'")
          .run(decision, decidedAt, grantId, owner, appId)
      : this.db
          .prepare("UPDATE app_permission_grants SET status = ?, decided_at = ? WHERE grant_id = ? AND owner = ? AND status = 'pending'")
          .run(decision, decidedAt, grantId, owner)
    if (Number(res.changes) !== 1) return null
    const row = this.db
      .prepare('SELECT * FROM app_permission_grants WHERE grant_id = ? AND owner = ?')
      .get(grantId, owner) as Record<string, unknown> | undefined
    return row ? this.mapPermissionRow(row) : null
  }

  // ---- Action ledger & spend limit tracking (H8) ----

  recordAction(input: {
    actionLogId?: string
    owner: string
    appId: string
    actionId: string
    caller: 'app_ui' | 'chief' | 'app_worker'
    outcome: AppActionLedgerOutcome
    simulatedPaper: boolean
    involvesMoney: boolean
    currency?: string | null
    amount?: number | null
    day: string
    outboundIntentId?: string | null
    undoDeadlineMs?: number | null
    installationId?: string | null
    snapshotSha256?: string | null
    args: Record<string, unknown>
    result?: unknown
    nowMs?: number
  }): AppActionLedgerEntry {
    const actionLogId = input.actionLogId ?? randomUUID()
    const createdAt = Math.trunc(input.nowMs ?? Date.now())
    const argsJson = JSON.stringify(input.args)
    const resultJson = input.result === undefined ? null : JSON.stringify(input.result)
    const undoDeadlineMs = input.undoDeadlineMs == null ? null : Math.trunc(input.undoDeadlineMs)
    this.db
      .prepare(`
        INSERT INTO app_action_ledger (
          action_log_id, owner, app_id, action_id, caller, outcome,
          simulated_paper, involves_money, currency, amount, day,
          outbound_intent_id, undo_deadline_ms, installation_id, snapshot_sha256,
          args_json, result_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        actionLogId,
        input.owner,
        input.appId,
        input.actionId,
        input.caller,
        input.outcome,
        input.simulatedPaper ? 1 : 0,
        input.involvesMoney ? 1 : 0,
        input.currency ?? null,
        input.amount ?? null,
        input.day,
        input.outboundIntentId ?? null,
        undoDeadlineMs,
        input.installationId ?? null,
        input.snapshotSha256 ?? null,
        argsJson,
        resultJson,
        createdAt,
      )
    return this.getAction(input.owner, actionLogId)!
  }

  /** Atomically claims an action transition (e.g. `scheduled_auto_undo -> executing` or `pending_owner_approval -> executing`). */
  claimActionOutcome(
    owner: string,
    appId: string,
    actionLogId: string,
    expectedOutcome: AppActionLedgerOutcome,
    nextOutcome: AppActionLedgerOutcome,
    opts: { day?: string; result?: unknown } = {},
  ): boolean {
    const resultJson = opts.result === undefined ? null : JSON.stringify(opts.result)
    const res = this.db
      .prepare(`
        UPDATE app_action_ledger
        SET outcome = ?,
            day = COALESCE(?, day),
            result_json = COALESCE(?, result_json)
        WHERE owner = ? AND app_id = ? AND action_log_id = ? AND outcome = ?
      `)
      .run(nextOutcome, opts.day ?? null, resultJson, owner, appId, actionLogId, expectedOutcome)
    return Number(res.changes) === 1
  }

  updateActionOutcome(
    owner: string,
    actionLogId: string,
    outcome: AppActionLedgerOutcome,
    result?: unknown,
    opts: { day?: string; amount?: number | null; expectedOutcome?: AppActionLedgerOutcome } = {},
  ): AppActionLedgerEntry | null {
    const resultJson = result === undefined ? null : JSON.stringify(result)
    const amountVal = opts.amount === undefined ? null : opts.amount
    if (opts.expectedOutcome) {
      this.db
        .prepare('UPDATE app_action_ledger SET outcome = ?, day = COALESCE(?, day), amount = COALESCE(?, amount), result_json = COALESCE(?, result_json) WHERE owner = ? AND action_log_id = ? AND outcome = ?')
        .run(outcome, opts.day ?? null, amountVal, resultJson, owner, actionLogId, opts.expectedOutcome)
    } else {
      this.db
        .prepare('UPDATE app_action_ledger SET outcome = ?, day = COALESCE(?, day), amount = COALESCE(?, amount), result_json = COALESCE(?, result_json) WHERE owner = ? AND action_log_id = ?')
        .run(outcome, opts.day ?? null, amountVal, resultJson, owner, actionLogId)
    }
    return this.getAction(owner, actionLogId)
  }

  listExecutingActions(owner?: string): AppActionLedgerEntry[] {
    const rows = owner
      ? (this.db.prepare("SELECT * FROM app_action_ledger WHERE owner = ? AND outcome = 'executing'").all(owner) as Array<Record<string, unknown>>)
      : (this.db.prepare("SELECT * FROM app_action_ledger WHERE outcome = 'executing'").all() as Array<Record<string, unknown>>)
    return rows.map((r) => this.mapActionRow(r))
  }

  /** Marks orphaned `executing` rows left behind by a dead process (or explicit boot recovery) as `denied`. */
  failInterruptedExecutingActions(
    owner?: string,
    shouldFailRow?: (entry: AppActionLedgerEntry) => boolean,
  ): number {
    const rows = this.listExecutingActions(owner)
    let count = 0
    for (const entry of rows) {
      if (shouldFailRow && !shouldFailRow(entry)) continue
      const res = this.db
        .prepare("UPDATE app_action_ledger SET outcome = 'denied', result_json = '{\"error\":\"interrupted_during_execution\"}' WHERE owner = ? AND action_log_id = ? AND outcome = 'executing'")
        .run(entry.owner, entry.actionLogId)
      count += Number(res.changes)
    }
    return count
  }

  listScheduledAutoUndoActions(owner?: string): AppActionLedgerEntry[] {
    const rows = owner
      ? (this.db
          .prepare("SELECT * FROM app_action_ledger WHERE owner = ? AND outcome = 'scheduled_auto_undo' ORDER BY undo_deadline_ms ASC")
          .all(owner) as Array<Record<string, unknown>>)
      : (this.db
          .prepare("SELECT * FROM app_action_ledger WHERE outcome = 'scheduled_auto_undo' ORDER BY undo_deadline_ms ASC")
          .all() as Array<Record<string, unknown>>)
    return rows.map((r) => this.mapActionRow(r))
  }

  getAction(owner: string, actionLogId: string): AppActionLedgerEntry | null {
    const row = this.db
      .prepare('SELECT * FROM app_action_ledger WHERE owner = ? AND action_log_id = ?')
      .get(owner, actionLogId) as Record<string, unknown> | undefined
    return row ? this.mapActionRow(row) : null
  }

  listActions(owner: string, appId: string, limit = 100): AppActionLedgerEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM app_action_ledger WHERE owner = ? AND app_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(owner, appId, Math.max(1, Math.min(limit, 500))) as Array<Record<string, unknown>>
    return rows.map((r) => this.mapActionRow(r))
  }

  /** Sums daily spend separately for live money (`mode='live'`) vs paper trading (`mode='paper'`). */
  getDailyMonetarySpend(
    owner: string,
    appId: string,
    day: string,
    opts: { mode?: 'live' | 'paper'; includePaper?: boolean; includePending?: boolean } = {},
  ): number {
    const mode = opts.mode ?? (opts.includePaper ? 'paper' : 'live')
    const outcomes = opts.includePending
      ? "('executed', 'executing', 'scheduled_auto_undo', 'pending_owner_approval')"
      : "('executed', 'executing', 'scheduled_auto_undo')"
    const modeClause = mode === 'paper'
      ? 'simulated_paper = 1 AND amount IS NOT NULL'
      : 'simulated_paper = 0 AND amount IS NOT NULL'
    const row = this.db
      .prepare(`
        SELECT COALESCE(SUM(amount), 0) AS total
        FROM app_action_ledger
        WHERE owner = ? AND app_id = ? AND day = ? AND ${modeClause} AND outcome IN ${outcomes}
      `)
      .get(owner, appId, day) as { total: number }
    return Number(row.total ?? 0)
  }

  private mapActionRow(r: Record<string, unknown>): AppActionLedgerEntry {
    return {
      actionLogId: String(r.action_log_id),
      owner: String(r.owner),
      appId: String(r.app_id),
      actionId: String(r.action_id),
      caller: String(r.caller) as AppActionLedgerEntry['caller'],
      outcome: String(r.outcome) as AppActionLedgerOutcome,
      simulatedPaper: Number(r.simulated_paper) === 1,
      involvesMoney: Number(r.involves_money) === 1,
      currency: r.currency == null ? null : String(r.currency),
      amount: r.amount == null ? null : Number(r.amount),
      day: String(r.day),
      outboundIntentId: r.outbound_intent_id == null ? null : String(r.outbound_intent_id),
      undoDeadlineMs: r.undo_deadline_ms == null ? null : Number(r.undo_deadline_ms),
      installationId: r.installation_id == null ? null : String(r.installation_id),
      snapshotSha256: r.snapshot_sha256 == null ? null : String(r.snapshot_sha256),
      args: JSON.parse(String(r.args_json)) as Record<string, unknown>,
      result: r.result_json == null ? null : JSON.parse(String(r.result_json)),
      createdAt: Number(r.created_at),
    }
  }

  // ---- Per-app Agent quota tracking (H9) ----

  recordAgentUsage(input: {
    owner: string
    appId: string
    mode: 'ask' | 'decide'
    tokens: number
    costUsd: number
    day: string
    occurredAtMs: number
  }): void {
    this.db
      .prepare(`
        INSERT INTO app_agent_usage (usage_id, owner, app_id, mode, tokens, cost_usd, day, occurred_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(randomUUID(), input.owner, input.appId, input.mode, Math.max(0, Math.trunc(input.tokens)), Math.max(0, input.costUsd), input.day, Math.trunc(input.occurredAtMs))
  }

  getHourlyAgentTokens(owner: string, appId: string, sinceMs: number): number {
    const row = this.db
      .prepare('SELECT COALESCE(SUM(tokens), 0) AS total FROM app_agent_usage WHERE owner = ? AND app_id = ? AND occurred_at >= ?')
      .get(owner, appId, Math.trunc(sinceMs)) as { total: number }
    return Number(row.total ?? 0)
  }

  getDailyAgentCostUsd(owner: string, appId: string, day: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM app_agent_usage WHERE owner = ? AND app_id = ? AND day = ?')
      .get(owner, appId, day) as { total: number }
    return Number(row.total ?? 0)
  }

  // ---- Signed static registry sources (H10) ----

  upsertRegistrySource(input: {
    registryId?: string
    owner: string
    name: string
    url: string
    publicKeyPem: string
    enabled?: boolean
    cachedCatalogJson?: string | null
    fetchedAt?: number | null
    nowMs?: number
  }): AppRegistrySourceRecord {
    const registryId = input.registryId ?? randomUUID()
    const now = Math.trunc(input.nowMs ?? Date.now())
    this.db
      .prepare(`
        INSERT INTO app_registry_sources (
          owner, registry_id, name, url, public_key_pem, enabled, cached_catalog_json, fetched_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner, registry_id) DO UPDATE SET
          name = excluded.name,
          url = excluded.url,
          public_key_pem = excluded.public_key_pem,
          enabled = excluded.enabled,
          cached_catalog_json = COALESCE(excluded.cached_catalog_json, app_registry_sources.cached_catalog_json),
          fetched_at = COALESCE(excluded.fetched_at, app_registry_sources.fetched_at),
          updated_at = excluded.updated_at
      `)
      .run(
        input.owner,
        registryId,
        input.name,
        input.url,
        input.publicKeyPem,
        (input.enabled ?? true) ? 1 : 0,
        input.cachedCatalogJson ?? null,
        input.fetchedAt ?? null,
        now,
      )
    return this.getRegistrySource(input.owner, registryId)!
  }

  getRegistrySource(owner: string, registryId: string): AppRegistrySourceRecord | null {
    const row = this.db
      .prepare('SELECT * FROM app_registry_sources WHERE owner = ? AND registry_id = ?')
      .get(owner, registryId) as Record<string, unknown> | undefined
    return row ? this.mapRegistryRow(row) : null
  }

  listRegistrySources(owner: string): AppRegistrySourceRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM app_registry_sources WHERE owner = ? ORDER BY name ASC')
      .all(owner) as Array<Record<string, unknown>>
    return rows.map((r) => this.mapRegistryRow(r))
  }

  deleteRegistrySource(owner: string, registryId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM app_registry_sources WHERE owner = ? AND registry_id = ?')
      .run(owner, registryId)
    return Number(res.changes) > 0
  }

  private mapRegistryRow(r: Record<string, unknown>): AppRegistrySourceRecord {
    return {
      registryId: String(r.registry_id),
      owner: String(r.owner),
      name: String(r.name),
      url: String(r.url),
      publicKeyPem: String(r.public_key_pem),
      enabled: Number(r.enabled) === 1,
      cachedCatalogJson: r.cached_catalog_json == null ? null : String(r.cached_catalog_json),
      fetchedAt: r.fetched_at == null ? null : Number(r.fetched_at),
      updatedAt: Number(r.updated_at),
    }
  }
}
