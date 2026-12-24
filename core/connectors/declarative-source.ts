import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  InitialHistoryScanBudget,
  McpSourceMapping,
  McpSourceSampleVerification,
  NormalizedSourceItem,
  SourceDeclaration,
  SourceItemLifecycleStatus,
} from '../contracts/plan-to-nine.ts'
import type { SecretVault } from '../security/vault.ts'
import { ensureUnifiedInboxTimersSourcesSchema } from '../storage/migrations/098-unified-inbox-timers-sources.ts'
import { withStoreSavepoint } from '../storage/savepoint.ts'
import {
  generateSetupForm,
  initialHistoryBudgetSchema,
  isDomainAllowed,
  itemLifecycleStatusSchema,
  normalizeDeclaredItem,
  normalizeItemStatus,
  oauth2PkceMetadataSchema,
  resolveDotPath,
  sourceConfigFieldSchema,
  sourceDeclarationSchema,
  sourceItemAttributeSchema,
  sourceItemSchemaValidator,
  sourceRiskManifestSchema,
  sourceSessionProjectionSchema,
  validateSourceConfig,
  validateSourceDeclaration,
  type GeneratedSourceForm,
  type ValidatedSourceConfig,
} from './declarative-source-schema.ts'

export {
  generateSetupForm,
  initialHistoryBudgetSchema,
  isDomainAllowed,
  itemLifecycleStatusSchema,
  normalizeDeclaredItem,
  normalizeItemStatus,
  oauth2PkceMetadataSchema,
  resolveDotPath,
  sourceConfigFieldSchema,
  sourceDeclarationSchema,
  sourceItemAttributeSchema,
  sourceItemSchemaValidator,
  sourceRiskManifestSchema,
  sourceSessionProjectionSchema,
  validateSourceConfig,
  validateSourceDeclaration,
  type GeneratedSourceForm,
  type ValidatedSourceConfig,
}

export type HistoryConsentStatus = 'pending' | 'approved' | 'declined' | 'completed'

export interface RegisteredDeclaredSource {
  readonly owner: string
  readonly sourceId: string
  readonly declaration: SourceDeclaration
  readonly mcpMapping: McpSourceMapping | null
  readonly config: Readonly<Record<string, unknown>>
  readonly trusted: boolean
  readonly localOnly: boolean
  readonly enabled: boolean
  /** Suggested by the agent and waiting for the owner. It has never connected to anything. */
  readonly proposed: boolean
  readonly historyConsentStatus: HistoryConsentStatus
  readonly historyBudget: InitialHistoryScanBudget | null
  readonly historyRemainingItems: number | null
  readonly historyBaselineAtMs: number | null
  readonly historyGrantVersion: string | null
  readonly sampleVerification: McpSourceSampleVerification | null
  readonly scheduleUpdatedAtMs: number
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

function rowToRegistered(row: Record<string, unknown>): RegisteredDeclaredSource {
  const declaration = JSON.parse(String(row.declaration_json)) as SourceDeclaration
  const trusted = Number(row.trusted) === 1
  const localOnly = Number(row.local_only) === 1
  return {
    owner: String(row.owner),
    sourceId: String(row.source_id),
    declaration: { ...declaration, trusted, localOnly },
    mcpMapping: typeof row.mcp_mapping_json === 'string' ? JSON.parse(row.mcp_mapping_json) as McpSourceMapping : null,
    config: JSON.parse(String(row.config_json ?? '{}')) as Record<string, unknown>,
    trusted,
    localOnly,
    enabled: Number(row.enabled) === 1,
    proposed: Number(row.proposed) === 1,
    historyConsentStatus: String(row.history_consent_status ?? 'pending') as HistoryConsentStatus,
    historyBudget: typeof row.history_budget_json === 'string' ? JSON.parse(row.history_budget_json) as InitialHistoryScanBudget : null,
    historyRemainingItems: row.history_remaining_items == null ? null : Number(row.history_remaining_items),
    historyBaselineAtMs: row.history_baseline_at_ms == null ? null : Number(row.history_baseline_at_ms),
    historyGrantVersion: row.history_grant_version == null ? null : String(row.history_grant_version),
    sampleVerification: typeof row.sample_verification_json === 'string'
      ? JSON.parse(row.sample_verification_json) as McpSourceSampleVerification
      : null,
    scheduleUpdatedAtMs: Number(row.schedule_updated_at_ms ?? row.created_at_ms ?? 0),
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
  }
}

export interface PersistedSourceItem extends NormalizedSourceItem {
  readonly owner: string
  readonly matterId: string | null
  readonly contentHash: string
  readonly transitionSeq: number
  readonly updatedAtMs: number
}

/**
 * Persistent SQLite registry for declarative, generic, and MCP sources (F1, F2, F3, F6, F7, B6).
 * Enforces `trusted: false` default on 3rd-party sources and keeps secrets strictly in `SecretVault`.
 */
export class DeclarativeSourceRegistry {
  private readonly db: DatabaseSync
  private readonly nowMs: () => number

  constructor(db: DatabaseSync, opts: { nowMs?: () => number } = {}) {
    this.db = db
    this.nowMs = opts.nowMs ?? (() => Date.now())
    ensureUnifiedInboxTimersSourcesSchema(this.db)
  }

  register(input: {
    readonly owner: string
    readonly declaration: SourceDeclaration
    readonly config?: Record<string, unknown>
    readonly secrets?: Record<string, string>
    readonly vault?: SecretVault
    readonly mcpMapping?: McpSourceMapping
    readonly sampleVerification?: McpSourceSampleVerification
    readonly enabled?: boolean
    readonly nowMs?: number
    readonly allowLoopback?: boolean
    readonly allowBuiltinOrigin?: boolean
  }): RegisteredDeclaredSource {
    const validated = validateSourceDeclaration(input.declaration)
    // Security #12: Reserve origin:'builtin' strictly for internal host catalog registration.
    if (validated.origin === 'builtin' && input.allowBuiltinOrigin !== true) {
      throw new Error(`origin 'builtin' is reserved for internal host catalog sources ('${validated.id}')`)
    }
    const existing = this.get(input.owner, validated.id)
    // Security #2: NEVER let a non-builtin declaration overwrite a builtin source or inherit its trusted flag!
    if (existing && existing.declaration.origin === 'builtin' && validated.origin !== 'builtin') {
      throw new Error(`Cannot overwrite builtin source '${validated.id}' with ${validated.origin} declaration`)
    }
    if (validated.transport === 'mcp_readonly_tool' && input.enabled !== false) {
      if (!input.sampleVerification?.schemaValid) {
        throw new Error('MCP source cannot be enabled before passing sample dry-run verification')
      }
    }
    // Check Vault for already-persisted secret fields of this source so updates/MCP registrations validate cleanly (#8).
    const existingSecretKeys = new Set<string>()
    if (input.vault) {
      for (const field of validated.configFields) {
        if ((field.secret || field.kind === 'secret') && input.vault.hasSecret(`source/${validated.id}/${field.key}`)) {
          existingSecretKeys.add(field.key)
        }
      }
    }
    const { config, secrets } = validateSourceConfig(
      validated,
      { ...(input.config ?? {}), ...(input.secrets ?? {}) },
      { existingSecretKeys, allowLoopback: input.allowLoopback },
    )
    if (Object.keys(secrets).length > 0 && !input.vault) {
      throw new Error('SecretVault is required to store source secrets')
    }

    const now = input.nowMs ?? this.nowMs()
    const trusted = validated.origin === 'builtin' ? validated.trusted : false
    const localOnly = validated.localOnly
    const enabled = input.enabled ?? true
    const normTz = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : 'UTC')
    const scheduleChanged = !existing
      || existing.declaration.transport !== validated.transport
      || String(existing.config.scheduleExpr ?? '').trim() !== String(config.scheduleExpr ?? '').trim()
      || normTz(existing.config.timeZone) !== normTz(config.timeZone)
    const scheduleUpdatedAtMs = scheduleChanged ? now : existing.scheduleUpdatedAtMs

    // Security #6: Wrap Vault snapshot + writes + DB commit in ONE rollback guard so partial Vault failures restore cleanly!
    const priorVaultValues = new Map<string, string | null>()
    try {
      if (input.vault && Object.keys(secrets).length > 0) {
        for (const [k, v] of Object.entries(secrets)) {
          const vaultKey = `source/${validated.id}/${k}`
          priorVaultValues.set(vaultKey, input.vault.getSecret(vaultKey))
          input.vault.setSecret(vaultKey, v)
        }
      }
      return withStoreSavepoint(this.db, () => {
        this.db.prepare(`
          INSERT INTO declared_sources (
            owner, source_id, origin, transport, declaration_json, mcp_mapping_json,
            config_json, trusted, local_only, enabled, history_consent_status,
            history_budget_json, sample_verification_json, schedule_updated_at_ms, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)
          ON CONFLICT(owner, source_id) DO UPDATE SET
            origin = excluded.origin,
            transport = excluded.transport,
            declaration_json = excluded.declaration_json,
            mcp_mapping_json = excluded.mcp_mapping_json,
            config_json = excluded.config_json,
            trusted = excluded.trusted,
            local_only = excluded.local_only,
            enabled = excluded.enabled,
            proposed = CASE WHEN excluded.enabled = 1 THEN 0 ELSE declared_sources.proposed END,
            history_consent_status = CASE
              WHEN declared_sources.origin <> excluded.origin OR declared_sources.transport <> excluded.transport
                THEN 'pending'
              ELSE declared_sources.history_consent_status
            END,
            history_budget_json = COALESCE(excluded.history_budget_json, declared_sources.history_budget_json),
            sample_verification_json = COALESCE(excluded.sample_verification_json, declared_sources.sample_verification_json),
            schedule_updated_at_ms = excluded.schedule_updated_at_ms,
            updated_at_ms = excluded.updated_at_ms
        `).run(
          input.owner,
          validated.id,
          validated.origin,
          validated.transport,
          JSON.stringify({ ...validated, trusted, localOnly }),
          input.mcpMapping ? JSON.stringify(input.mcpMapping) : null,
          JSON.stringify(config),
          trusted ? 1 : 0,
          localOnly ? 1 : 0,
          enabled ? 1 : 0,
          validated.initialHistoryBudget ? JSON.stringify(validated.initialHistoryBudget) : null,
          input.sampleVerification ? JSON.stringify(input.sampleVerification) : null,
          scheduleUpdatedAtMs,
          now,
          now,
        )
        return this.get(input.owner, validated.id)!
      })
    } catch (error) {
      if (input.vault) {
        for (const [vaultKey, prev] of priorVaultValues) {
          if (prev === null) input.vault.deleteSecret(vaultKey)
          else input.vault.setSecret(vaultKey, prev)
        }
      }
      throw error
    }
  }

  /** Idempotently ensure a built-in connector declaration is present for generalized sidebar/item projection (F4/F7). */
  ensureBuiltinRegistered(
    owner: string,
    declaration: SourceDeclaration,
    opts: { trusted?: boolean; localOnly?: boolean; enabled?: boolean; nowMs?: number } = {},
  ): RegisteredDeclaredSource {
    const existing = this.get(owner, declaration.id)
    const now = opts.nowMs ?? this.nowMs()
    if (existing) {
      // The shipped declaration can change between versions. The owner's own choices (trust, local-only, consent) stay.
      const shipped = JSON.stringify({ ...declaration, origin: 'builtin', trusted: existing.trusted, localOnly: existing.localOnly })
      if (shipped === JSON.stringify(existing.declaration)) return existing
      this.db.prepare(`UPDATE declared_sources SET declaration_json = ?,
        history_budget_json = COALESCE(history_budget_json, ?), updated_at_ms = ? WHERE owner = ? AND source_id = ?`)
        .run(shipped, declaration.initialHistoryBudget ? JSON.stringify(declaration.initialHistoryBudget) : null, now, owner, declaration.id)
      return this.get(owner, declaration.id)!
    }
    const trusted = opts.trusted ?? declaration.trusted
    const localOnly = opts.localOnly ?? declaration.localOnly
    return withStoreSavepoint(this.db, () => {
      this.db.prepare(`
        INSERT OR IGNORE INTO declared_sources (
          owner, source_id, origin, transport, declaration_json, mcp_mapping_json,
          config_json, trusted, local_only, enabled, history_consent_status,
          history_budget_json, sample_verification_json, schedule_updated_at_ms, created_at_ms, updated_at_ms
        ) VALUES (?, ?, 'builtin', 'builtin_connector', ?, NULL, '{}', ?, ?, ?, 'pending', ?, NULL, ?, ?, ?)
      `).run(
        owner,
        declaration.id,
        JSON.stringify({ ...declaration, origin: 'builtin', trusted, localOnly }),
        trusted ? 1 : 0,
        localOnly ? 1 : 0,
        opts.enabled === false ? 0 : 1,
        declaration.initialHistoryBudget ? JSON.stringify(declaration.initialHistoryBudget) : null,
        now,
        now,
        now,
      )
      return this.get(owner, declaration.id)!
    })
  }

  propose(owner: string, declaration: SourceDeclaration, mapping: McpSourceMapping | undefined, nowMs = this.nowMs()): RegisteredDeclaredSource {
    const validated = validateSourceDeclaration(declaration)
    const existing = this.get(owner, validated.id)
    if (existing && !existing.proposed) throw new Error(`Invalid proposal: '${validated.id}' is already set up`)
    this.db.prepare(`
      INSERT INTO declared_sources (
        owner, source_id, origin, transport, declaration_json, mcp_mapping_json, trusted, local_only, enabled, proposed,
        history_budget_json, schedule_updated_at_ms, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, 0, 1, ?, ?, ?, ?)
      ON CONFLICT(owner, source_id) DO UPDATE SET
        origin = excluded.origin, transport = excluded.transport, declaration_json = excluded.declaration_json,
        mcp_mapping_json = excluded.mcp_mapping_json, local_only = excluded.local_only, history_budget_json = excluded.history_budget_json,
        sample_verification_json = NULL, updated_at_ms = excluded.updated_at_ms
    `).run(owner, validated.id, validated.origin, validated.transport, JSON.stringify(validated), mapping ? JSON.stringify(mapping) : null,
      validated.localOnly ? 1 : 0, validated.initialHistoryBudget ? JSON.stringify(validated.initialHistoryBudget) : null, nowMs, nowMs, nowMs)
    return this.get(owner, validated.id)!
  }

  /** The owner approved it and a sample came back as described. */
  accept(owner: string, sourceId: string, nowMs = this.nowMs()): void {
    this.db.prepare('UPDATE declared_sources SET enabled = 1, proposed = 0, sample_verification_json = NULL, updated_at_ms = ? WHERE owner = ? AND source_id = ?')
      .run(nowMs, owner, sourceId)
  }

  /** Kept so the agent can read what went wrong and propose a better mapping. */
  recordFailure(owner: string, sourceId: string, reason: string, nowMs = this.nowMs()): void {
    const failure: McpSourceSampleVerification = { verifiedAtMs: nowMs, sampleItemCount: 0, sampleItemIds: [], schemaValid: false, failureReason: reason.slice(0, 500) }
    this.db.prepare('UPDATE declared_sources SET sample_verification_json = ?, updated_at_ms = ? WHERE owner = ? AND source_id = ? AND proposed = 1')
      .run(JSON.stringify(failure), nowMs, owner, sourceId)
  }

  get(owner: string, sourceId: string): RegisteredDeclaredSource | null {
    const row = this.db.prepare('SELECT * FROM declared_sources WHERE owner = ? AND source_id = ?')
      .get(owner, sourceId) as Record<string, unknown> | undefined
    return row ? rowToRegistered(row) : null
  }

  list(owner: string, opts: { enabledOnly?: boolean } = {}): readonly RegisteredDeclaredSource[] {
    const rows = this.db.prepare(`
      SELECT * FROM declared_sources
      WHERE owner = ? AND (? = 0 OR enabled = 1)
      ORDER BY created_at_ms ASC, source_id ASC
    `).all(owner, opts.enabledOnly ? 1 : 0) as Array<Record<string, unknown>>
    return rows.map(rowToRegistered)
  }

  /** Owner explicitly marks a source trusted/untrusted (F6) or local-only (F7). */
  updatePolicy(owner: string, sourceId: string, patch: { trusted?: boolean; localOnly?: boolean; enabled?: boolean }, nowMs = this.nowMs()): RegisteredDeclaredSource | null {
    const current = this.get(owner, sourceId)
    if (!current) return null
    const trusted = patch.trusted ?? current.trusted
    const localOnly = patch.localOnly ?? current.localOnly
    const enabled = patch.enabled ?? current.enabled
    if (patch.enabled && current.proposed) throw new Error('Invalid change: approve this source first')
    if (enabled && current.declaration.transport === 'mcp_readonly_tool' && !current.sampleVerification?.schemaValid) {
      throw new Error('MCP source cannot be enabled before passing sample dry-run verification')
    }
    const updatedDecl: SourceDeclaration = { ...current.declaration, trusted, localOnly }
    this.db.prepare(`
      UPDATE declared_sources
      SET trusted = ?, local_only = ?, enabled = ?, declaration_json = ?, updated_at_ms = ?
      WHERE owner = ? AND source_id = ?
    `).run(trusted ? 1 : 0, localOnly ? 1 : 0, enabled ? 1 : 0, JSON.stringify(updatedDecl), nowMs, owner, sourceId)
    return this.get(owner, sourceId)
  }

  /** Record owner decision on upfront initial history backfill budget (B6, #1/#2/#3/#8). */
  recordHistoryConsent(
    owner: string,
    sourceId: string,
    status: HistoryConsentStatus,
    budget?: InitialHistoryScanBudget,
    nowMs = this.nowMs(),
  ): RegisteredDeclaredSource | null {
    const current = this.get(owner, sourceId)
    if (!current) return null
    const nextBudget = status === 'approved'
      ? (budget ?? current.historyBudget ?? DEFAULT_HISTORY_SCAN_BUDGET)
      : (budget ?? current.historyBudget)
    const remaining = status === 'approved' && nextBudget
      ? Math.max(1, Math.floor(nextBudget.maxItems))
      : (status === 'completed' ? 0 : null)
    const rewindingToApproved = status === 'approved' && current.historyConsentStatus !== 'approved'
    const changed = this.transaction(() => {
      const res = this.db.prepare(`
        UPDATE declared_sources
        SET history_consent_status = ?,
            history_budget_json = COALESCE(?, history_budget_json),
            history_remaining_items = ?,
            updated_at_ms = ?
        WHERE owner = ? AND source_id = ?
      `).run(status, nextBudget ? JSON.stringify(nextBudget) : null, remaining, nowMs, owner, sourceId)
      if (!Number(res.changes ?? 0)) return false
      if (rewindingToApproved && this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='inbox_cursors'").get()) {
        // B6 (#3): Rewind cached ETag / file byte-offset / relay / MCP cursors on pending/declined -> approved!
        this.db.prepare("DELETE FROM inbox_cursors WHERE owner = ? AND source_id = ? AND stream_key <> 'cron'")
          .run(owner, sourceId)
      }
      return true
    })
    return changed ? this.get(owner, sourceId) : null
  }

  /** Read durable baseline-seen undated item hashes for pre-consent filtering (#2/#137). */
  getBaselineSeenUndated(owner: string, sourceId: string): Map<string, string> {
    const out = new Map<string, string>()
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='source_item_states'").get()) return out
    const rows = this.db.prepare(`
      SELECT item_key, state_json FROM source_item_states
      WHERE owner = ? AND source_id = ? AND grant_version = 'baseline'
    `).all(owner, sourceId) as Array<{ item_key: string; state_json: string }>
    for (const r of rows) {
      try {
        const parsed = JSON.parse(String(r.state_json)) as { contentHash?: unknown }
        if (typeof parsed.contentHash === 'string') out.set(String(r.item_key), parsed.contentHash)
      } catch { /* skip malformed */ }
    }
    return out
  }

  /** Return IDs already ingested into durable `source_items` so live reversals back to baseline state are never dropped (#137). */
  getIngestedItemIds(owner: string, sourceId: string): Set<string> {
    const out = new Set<string>()
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='source_items'").get()) return out
    const rows = this.db.prepare('SELECT item_id FROM source_items WHERE owner = ? AND source_id = ?').all(owner, sourceId) as Array<{ item_id: string }>
    for (const r of rows) out.add(String(r.item_id))
    return out
  }

  /** Atomically deduct history budget & record baseline inside cursor CAS transaction (#1/#2/#4). */
  applyTransactionalHistoryProgress(
    owner: string,
    sourceId: string,
    update: {
      readonly consumedBudget?: number
      readonly fallbackMaxItems?: number
      readonly baselineAtMs?: number | null
      readonly baselineUndatedSeen?: readonly { readonly itemId: string; readonly contentHash: string }[]
    },
    nowMs = this.nowMs(),
  ): void {
    const consumed = Math.max(0, Math.floor(update.consumedBudget ?? 0))
    if (consumed > 0) {
      const fallback = Math.max(1, Math.floor(update.fallbackMaxItems ?? DEFAULT_HISTORY_SCAN_BUDGET.maxItems))
      this.db.prepare(`
        UPDATE declared_sources
        SET history_remaining_items = MAX(0, COALESCE(history_remaining_items, ?) - ?),
            updated_at_ms = ?
        WHERE owner = ? AND source_id = ?
      `).run(fallback, consumed, nowMs, owner, sourceId)
    }
    if (update.baselineAtMs != null) {
      this.db.prepare(`
        UPDATE declared_sources
        SET history_baseline_at_ms = COALESCE(history_baseline_at_ms, ?),
            updated_at_ms = ?
        WHERE owner = ? AND source_id = ?
      `).run(update.baselineAtMs, nowMs, owner, sourceId)
    }
    if (update.baselineUndatedSeen?.length && this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='source_item_states'").get()) {
      const stmt = this.db.prepare(`
        INSERT INTO source_item_states (owner, source_id, grant_version, item_key, thread_key, state_json, transition_seq, updated_at_ms)
        VALUES (?, ?, 'baseline', ?, '', ?, 0, ?)
        ON CONFLICT(owner, source_id, grant_version, item_key) DO NOTHING
      `)
      for (const entry of update.baselineUndatedSeen) {
        stmt.run(owner, sourceId, entry.itemId, JSON.stringify({ contentHash: entry.contentHash }), nowMs)
      }
    }
  }

  /** Persist grant-bound history baseline, remaining item budget, or completion status (#1/#2/#8). */
  updateHistoryProgress(
    owner: string,
    sourceId: string,
    patch: {
      readonly status?: HistoryConsentStatus
      readonly remainingItems?: number | null
      readonly baselineAtMs?: number | null
      readonly grantVersion?: string | null
    },
    nowMs = this.nowMs(),
  ): void {
    const current = this.get(owner, sourceId)
    if (!current) return
    const nextStatus = patch.status ?? current.historyConsentStatus
    const nextRemaining = patch.remainingItems !== undefined ? patch.remainingItems : current.historyRemainingItems
    const nextBaseline = patch.baselineAtMs !== undefined ? patch.baselineAtMs : current.historyBaselineAtMs
    const nextGrant = patch.grantVersion !== undefined ? patch.grantVersion : current.historyGrantVersion
    this.db.prepare(`
      UPDATE declared_sources
      SET history_consent_status = ?, history_remaining_items = ?,
          history_baseline_at_ms = ?, history_grant_version = ?, updated_at_ms = ?
      WHERE owner = ? AND source_id = ?
    `).run(nextStatus, nextRemaining, nextBaseline, nextGrant, nowMs, owner, sourceId)
  }

  remove(owner: string, sourceId: string, vault?: SecretVault): boolean {
    const current = this.get(owner, sourceId)
    if (!current) return false
    if (vault) {
      for (const field of current.declaration.configFields) {
        if (field.secret || field.kind === 'secret') {
          try { vault.deleteSecret(`source/${sourceId}/${field.key}`) } catch { /* ignore */ }
        }
      }
      try { vault.deleteSecret(`oauth/${sourceId}`) } catch { /* ignore */ }
    }
    this.db.prepare('DELETE FROM source_items WHERE owner = ? AND source_id = ?').run(owner, sourceId)
    const res = this.db.prepare('DELETE FROM declared_sources WHERE owner = ? AND source_id = ?').run(owner, sourceId)
    return Number(res.changes ?? 0) > 0
  }

  /** Execute an atomic savepoint transaction on the backing SQLite store (B1/F5). */
  transaction<T>(fn: () => T): T {
    return withStoreSavepoint(this.db, fn)
  }

  getItem(owner: string, sourceId: string, itemId: string): PersistedSourceItem | null {
    const r = this.db.prepare(`
      SELECT * FROM source_items WHERE owner = ? AND source_id = ? AND item_id = ?
    `).get(owner, sourceId, itemId) as Record<string, unknown> | undefined
    if (!r) return null
    return {
      owner: String(r.owner),
      sourceId: String(r.source_id),
      id: String(r.item_id),
      status: String(r.status) as SourceItemLifecycleStatus,
      ref: String(r.ref),
      title: String(r.title),
      ...(r.body != null ? { body: String(r.body) } : {}),
      sessionKey: String(r.session_key),
      ...(r.counterpart_ref != null ? { counterpartRef: String(r.counterpart_ref) } : {}),
      ...(typeof r.cross_refs_json === 'string' ? { crossRefs: JSON.parse(r.cross_refs_json) as string[] } : {}),
      attributes: JSON.parse(String(r.attributes_json ?? '{}')) as Record<string, unknown>,
      matterId: r.matter_id == null ? null : String(r.matter_id),
      contentHash: String(r.content_hash ?? ''),
      transitionSeq: Number(r.transition_seq ?? 0),
      occurredAtMs: Number(r.occurred_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    }
  }

  upsertItem(
    owner: string,
    item: NormalizedSourceItem,
    matterId?: string | null,
    nowMs = this.nowMs(),
    meta?: { readonly contentHash?: string; readonly transitionSeq?: number },
  ): PersistedSourceItem {
    const sessionKey = item.sessionKey ?? item.sourceId
    const contentHash = meta?.contentHash ?? ''
    const transitionSeq = meta?.transitionSeq ?? 0
    const forceUpdate = item.attributes.__undated === true || transitionSeq > 0
    this.db.prepare(`
      INSERT INTO source_items (
        owner, source_id, item_id, status, ref, title, body, session_key,
        counterpart_ref, cross_refs_json, attributes_json, matter_id,
        content_hash, transition_seq, occurred_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner, source_id, item_id) DO UPDATE SET
        status = CASE WHEN ? = 1 OR excluded.occurred_at_ms >= source_items.occurred_at_ms THEN excluded.status ELSE source_items.status END,
        ref = CASE WHEN ? = 1 OR excluded.occurred_at_ms >= source_items.occurred_at_ms THEN excluded.ref ELSE source_items.ref END,
        title = CASE WHEN ? = 1 OR excluded.occurred_at_ms >= source_items.occurred_at_ms THEN excluded.title ELSE source_items.title END,
        body = CASE WHEN ? = 1 OR excluded.occurred_at_ms >= source_items.occurred_at_ms THEN excluded.body ELSE source_items.body END,
        session_key = CASE WHEN ? = 1 OR excluded.occurred_at_ms >= source_items.occurred_at_ms THEN excluded.session_key ELSE source_items.session_key END,
        counterpart_ref = CASE WHEN ? = 1 OR excluded.occurred_at_ms >= source_items.occurred_at_ms THEN excluded.counterpart_ref ELSE source_items.counterpart_ref END,
        cross_refs_json = CASE WHEN ? = 1 OR excluded.occurred_at_ms >= source_items.occurred_at_ms THEN excluded.cross_refs_json ELSE source_items.cross_refs_json END,
        attributes_json = CASE WHEN ? = 1 OR excluded.occurred_at_ms >= source_items.occurred_at_ms THEN excluded.attributes_json ELSE source_items.attributes_json END,
        matter_id = COALESCE(excluded.matter_id, source_items.matter_id),
        content_hash = CASE WHEN ? = 1 OR excluded.occurred_at_ms >= source_items.occurred_at_ms THEN excluded.content_hash ELSE source_items.content_hash END,
        transition_seq = MAX(source_items.transition_seq, excluded.transition_seq),
        occurred_at_ms = MAX(source_items.occurred_at_ms, excluded.occurred_at_ms),
        updated_at_ms = CASE WHEN ? = 1 OR excluded.occurred_at_ms >= source_items.occurred_at_ms THEN excluded.updated_at_ms ELSE source_items.updated_at_ms END
    `).run(
      owner, item.sourceId, item.id, item.status, item.ref, item.title, item.body ?? null, sessionKey,
      item.counterpartRef ?? null, item.crossRefs ? JSON.stringify(item.crossRefs) : null,
      JSON.stringify(item.attributes), matterId ?? null, contentHash, transitionSeq, item.occurredAtMs, nowMs,
      forceUpdate ? 1 : 0, forceUpdate ? 1 : 0, forceUpdate ? 1 : 0, forceUpdate ? 1 : 0,
      forceUpdate ? 1 : 0, forceUpdate ? 1 : 0, forceUpdate ? 1 : 0, forceUpdate ? 1 : 0,
      forceUpdate ? 1 : 0, forceUpdate ? 1 : 0,
    )
    return this.getItem(owner, item.sourceId, item.id) ?? { ...item, owner, sessionKey, matterId: matterId ?? null, contentHash, transitionSeq, updatedAtMs: nowMs }
  }

  linkItem(owner: string, sourceId: string, itemId: string, matterId: string): void {
    this.db.prepare('UPDATE source_items SET matter_id = ? WHERE owner = ? AND source_id = ? AND item_id = ?')
      .run(matterId, owner, sourceId, itemId)
  }

  listItems(owner: string, sourceId: string, opts: { sessionKey?: string; limit?: number } = {}): readonly PersistedSourceItem[] {
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 60)))
    const rows = this.db.prepare(`
      SELECT * FROM source_items
      WHERE owner = ? AND source_id = ? AND (? IS NULL OR session_key = ?)
      ORDER BY occurred_at_ms DESC, item_id DESC
      LIMIT ?
    `).all(owner, sourceId, opts.sessionKey ?? null, opts.sessionKey ?? null, limit) as Array<Record<string, unknown>>
    return rows.map(r => ({
      owner: String(r.owner),
      sourceId: String(r.source_id),
      id: String(r.item_id),
      status: String(r.status) as SourceItemLifecycleStatus,
      ref: String(r.ref),
      title: String(r.title),
      ...(r.body != null ? { body: String(r.body) } : {}),
      sessionKey: String(r.session_key),
      ...(r.counterpart_ref != null ? { counterpartRef: String(r.counterpart_ref) } : {}),
      ...(typeof r.cross_refs_json === 'string' ? { crossRefs: JSON.parse(r.cross_refs_json) as string[] } : {}),
      attributes: JSON.parse(String(r.attributes_json ?? '{}')) as Record<string, unknown>,
      matterId: r.matter_id == null ? null : String(r.matter_id),
      contentHash: String(r.content_hash ?? ''),
      transitionSeq: Number(r.transition_seq ?? 0),
      occurredAtMs: Number(r.occurred_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    }))
  }
}

export const DEFAULT_HISTORY_SCAN_BUDGET: InitialHistoryScanBudget = {
  maxLookbackDays: 14,
  maxItems: 500,
  estimatedEventQuotaCost: 50,
  requiresExplicitOwnerConsent: true,
}

export function computeUndatedItemHash(item: NormalizedSourceItem): string {
  return createHash('sha256')
    .update(JSON.stringify([item.status, item.title, item.body ?? '', item.ref, item.counterpartRef ?? '']))
    .digest('hex')
    .slice(0, 24)
}

/**
 * Shared B6 consent & budget item filter for generic HTTP/relay/file and MCP polled sources (#1/#2).
 * - `'declined'` or unapproved `'pending'`: drops historical dated items before baseline AND records
 *   initial-poll undated items into baseline-seen (so pre-existing undated backlog is never admitted without consent,
 *   while genuinely new or mutated undated items arriving after baseline ARE admitted live!).
 * - `'approved'`: enforces `maxLookbackDays` and remaining `maxItems` (falling back to safe default budget).
 */
export function filterPolledItemsByHistoryConsent(
  source: RegisteredDeclaredSource,
  items: readonly NormalizedSourceItem[],
  nowMs: number,
  baselineSeen?: ReadonlyMap<string, string>,
  opts?: { readonly currentItemIds?: ReadonlySet<string>; readonly hasMorePages?: boolean },
): {
  readonly items: readonly NormalizedSourceItem[]
  readonly consumedBudget: number
  readonly nextBaselineAtMs?: number
  readonly baselineUndatedToRecord?: readonly { readonly itemId: string; readonly contentHash: string }[]
} {
  const status = source.historyConsentStatus
  const establishingBaseline = source.historyBaselineAtMs == null
  const baselineMs = source.historyBaselineAtMs ?? source.createdAtMs
  const sealBaseline = establishingBaseline && !opts?.hasMorePages
  const currentItemIds = opts?.currentItemIds
  if (status === 'declined' || (status === 'pending' && source.historyBudget?.requiresExplicitOwnerConsent !== false)) {
    const admitted: NormalizedSourceItem[] = []
    const baselineUndatedToRecord: Array<{ itemId: string; contentHash: string }> = []
    for (const item of items) {
      if (item.attributes.__undated === true) {
        if (currentItemIds?.has(item.id)) {
          admitted.push(item)
          continue
        }
        const hash = computeUndatedItemHash(item)
        if (establishingBaseline) {
          baselineUndatedToRecord.push({ itemId: item.id, contentHash: hash })
          continue
        }
        if (baselineSeen?.get(item.id) === hash) continue
        admitted.push(item)
      } else if (item.occurredAtMs >= baselineMs) {
        admitted.push(item)
      }
    }
    return {
      items: admitted,
      consumedBudget: 0,
      ...(sealBaseline ? { nextBaselineAtMs: baselineMs } : {}),
      ...(baselineUndatedToRecord.length ? { baselineUndatedToRecord } : {}),
    }
  }
  if (status === 'approved' || (status === 'pending' && source.historyBudget?.requiresExplicitOwnerConsent === false)) {
    const budget = source.historyBudget ?? DEFAULT_HISTORY_SCAN_BUDGET
    const lookbackCutoff = nowMs - Math.max(1, budget.maxLookbackDays) * 86_400_000
    const remaining = source.historyRemainingItems ?? Math.max(1, budget.maxItems)
    const historical: NormalizedSourceItem[] = []
    const live: NormalizedSourceItem[] = []
    const baselineUndatedToRecord: Array<{ itemId: string; contentHash: string }> = []
    for (const item of items) {
      if (item.attributes.__undated === true) {
        if (currentItemIds?.has(item.id)) {
          live.push(item)
          continue
        }
        const hash = computeUndatedItemHash(item)
        if (establishingBaseline) {
          baselineUndatedToRecord.push({ itemId: item.id, contentHash: hash })
          historical.push(item)
        } else {
          const baseHash = baselineSeen?.get(item.id)
          if (baseHash !== undefined && baseHash === hash) historical.push(item)
          else live.push(item)
        }
      } else {
        if (item.occurredAtMs < lookbackCutoff) continue
        if (item.occurredAtMs < baselineMs) historical.push(item)
        else live.push(item)
      }
    }
    const admittedHistorical = historical.slice(0, Math.max(0, remaining))
    return {
      items: [...admittedHistorical, ...live],
      consumedBudget: admittedHistorical.length,
      ...(sealBaseline ? { nextBaselineAtMs: baselineMs } : {}),
      ...(baselineUndatedToRecord.length ? { baselineUndatedToRecord } : {}),
    }
  }
  return { items, consumedBudget: 0 }
}
