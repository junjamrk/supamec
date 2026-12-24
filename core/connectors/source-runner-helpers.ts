import type { DatabaseSync } from 'node:sqlite'
import type {
  InitialHistoryScanBudget,
  NormalizedSourceItem,
  SourceDeclaration,
  SourceItemLifecycleStatus,
} from '../contracts/plan-to-nine.ts'
import { parseRef, type Change, type Ref } from '../domain.ts'
import type { HookBus } from '../hooks/bus.ts'
import { WatchCursorExpired, type Clock, type Gap, type UserSessionConnector } from '../ports.ts'
import { ConnectorSetupError } from './manifest.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { TimerService } from '../proactivity/scheduler/timers.ts'
import type { ApiEvent } from '../api/schemas.ts'
import type { EventMailboxStore } from '../storage/event-mailbox.ts'
import type { SensorBus } from './sensor-bus.ts'
import type { Store } from '../storage/store.ts'
import { ownerActionFor } from './declarative-source-schema.ts'
import { DeclarativeSourceRegistry, normalizeItemStatus, type RegisteredDeclaredSource } from './declarative-source.ts'
import type { InboxSourceRuntime } from './inbox-runtime.ts'
import { SourceItemMatterBridge } from './matter-bridge.ts'
import type { UnifiedInbox } from './unified-inbox.ts'

export type StreamAliasMap = ReadonlyMap<Ref, Ref>
export type InitialSyncMode = 'baseline_only' | 'backfill'
export type OnArchivedChange = (source: string, sessionOwner: Ref, row: Change, receivedAt: number, grantVersion: string, live: boolean) => void

export interface SourceSyncDescriptorOverrides {
  readonly initialSyncMode?: InitialSyncMode
  readonly descriptor?: { readonly initialSyncMode?: InitialSyncMode }
  readonly options?: { readonly initialSyncMode?: InitialSyncMode }
}

export interface SourceRunnerOptions {
  initialSyncMode?: InitialSyncMode
  mailbox?: EventMailboxStore
  unifiedInbox?: UnifiedInbox
  inboxRuntime?: InboxSourceRuntime
  canonicalSourceId?: string
  trustedSource?: boolean
  localOnlySource?: boolean
  owner?: string
  accountId?: string
  expectedGrant?: Awaited<ReturnType<UserSessionConnector['me']>>
  sensorBus?: SensorBus
  hookBus?: HookBus
}

export interface SourceRunnerConfig extends SourceRunnerOptions {
  name: string
  connector: UserSessionConnector & SourceSyncDescriptorOverrides
  clock: Clock
  store: Store
  publish: (event: ApiEvent) => void
  onArchived?: OnArchivedChange
  onRegistered?: (source: string, member: Ref, stream: Ref, version: string) => void
  privateEvents?: {
    withdrawn: (source: string, member: Ref, stream: Ref, version: string, target: Ref, event: Ref, live: boolean) => void
    ready: (source: string, member: Ref, version: string) => void
  }
}

export interface PreIngestReconciliationResult {
  toIngest: Array<{ change: Change; canonicalStream: Ref }>
  skippedDuplicates: Array<{ officialId: Ref }>
  reconciliation?: unknown
}

export interface PlatformDedupeHook {
  resolveOfficialCandidate?(row: Change, canonicalStream: Ref): { officialStream: Ref; item: Change } | null
  isNativeMessage?(row: Change): boolean
  reconcile(nativeChanges: readonly Change[], incomingChanges: readonly Change[], confirmedAliases: StreamAliasMap, options?: { toleranceMs?: number }): PreIngestReconciliationResult
}

export const INITIAL_HISTORY_CAP_GAP_REASON = 'initial_history_item_cap'

export interface SourceAdapterMeta {
  readonly sourceId: string
  readonly connectorId?: string
  readonly declaration?: SourceDeclaration
  readonly trusted?: boolean
  readonly localOnly?: boolean
}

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

type AnnotatedConnector = UserSessionConnector & {
  __sourceAdapterMeta?: SourceAdapterMeta
  readonly canonicalSourceId?: string
  readonly declaration?: SourceDeclaration
  readonly trusted?: boolean
  readonly localOnly?: boolean
  setLiveBaseline?(atMs: number): void
  setHistoryLookbackMs?(ms: number | undefined): void
  discardUncommittedChanges?(ids: readonly Ref[]): void
  commitObservedChanges?(ids: readonly Ref[]): void
  attachStateStore?(store: {
    load(grantVersion: string): readonly Record<string, unknown>[]
    save(grantVersion: string, entries: readonly Record<string, unknown>[]): void
    remove(grantVersion: string, itemKeys: readonly string[]): void
  }): void
}

export function attachConnectorAdapterMeta(connector: UserSessionConnector, meta: SourceAdapterMeta): void {
  ;(connector as AnnotatedConnector).__sourceAdapterMeta = meta
}

export function extractConnectorMeta(
  connector: UserSessionConnector,
  fallbackName: string,
): SourceAdapterMeta {
  const annotated = connector as AnnotatedConnector
  const attached = annotated.__sourceAdapterMeta
  const directSourceId = typeof annotated.canonicalSourceId === 'string' && annotated.canonicalSourceId.trim()
    ? annotated.canonicalSourceId.trim()
    : undefined
  const directLocalOnly = typeof annotated.localOnly === 'boolean' ? annotated.localOnly : undefined
  const directTrusted = typeof annotated.trusted === 'boolean' ? annotated.trusted : undefined
  const directDecl = annotated.declaration && typeof annotated.declaration === 'object'
    ? annotated.declaration
    : undefined
  return {
    sourceId: attached?.sourceId ?? directSourceId ?? fallbackName,
    connectorId: attached?.connectorId ?? fallbackName,
    declaration: attached?.declaration ?? directDecl,
    trusted: attached?.trusted ?? directTrusted,
    localOnly: directLocalOnly ?? attached?.localOnly,
  }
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

function lookupDeclaredRow(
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

/**
 * Attach durable per-grant item state store (`source_item_states`) onto connectors supporting it (#16).
 */
export function attachConnectorStateStore(
  connector: UserSessionConnector,
  db: DatabaseSync,
  owner: string,
  canonicalSourceId: string,
): void {
  const annotated = connector as AnnotatedConnector
  if (typeof annotated.attachStateStore !== 'function') return
  const hasTable = () => Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='source_item_states'").get(),
  )
  annotated.attachStateStore({
    load(grantVersion) {
      if (!hasTable()) return []
      const rows = db.prepare(`
        SELECT state_json FROM source_item_states
        WHERE owner = ? AND source_id = ? AND grant_version = ?
        ORDER BY updated_at_ms ASC
      `).all(owner, canonicalSourceId, grantVersion) as Array<{ state_json: string }>
      const out: Record<string, unknown>[] = []
      for (const r of rows) {
        try { out.push(JSON.parse(String(r.state_json)) as Record<string, unknown>) } catch { /* skip malformed */ }
      }
      return out
    },
    save(grantVersion, entries) {
      if (!hasTable() || entries.length === 0) return
      const stmt = db.prepare(`
        INSERT INTO source_item_states (owner, source_id, grant_version, item_key, thread_key, state_json, transition_seq, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner, source_id, grant_version, item_key) DO UPDATE SET
          thread_key = excluded.thread_key,
          state_json = excluded.state_json,
          transition_seq = MAX(source_item_states.transition_seq, excluded.transition_seq),
          updated_at_ms = excluded.updated_at_ms
      `)
      const now = Date.now()
      for (const entry of entries) {
        const key = String(entry.messageId ?? entry.uid ?? entry.itemKey ?? '')
        if (!key) continue
        const threadKey = String(entry.threadId ?? entry.threadKey ?? '')
        const seq = Number(entry.transitionSeq ?? 0)
        stmt.run(owner, canonicalSourceId, grantVersion, key, threadKey, JSON.stringify(entry), seq, now)
      }
    },
    remove(grantVersion, itemKeys) {
      if (!hasTable() || itemKeys.length === 0) return
      const stmt = db.prepare(
        'DELETE FROM source_item_states WHERE owner = ? AND source_id = ? AND grant_version = ? AND item_key = ?',
      )
      for (const key of itemKeys) stmt.run(owner, canonicalSourceId, grantVersion, key)
    },
  })
}

export function configureConnectorConsentWindow(
  connector: UserSessionConnector,
  bounds: ResolvedHistoryBounds,
  untilMs: number,
): void {
  const annotated = connector as AnnotatedConnector
  if (bounds.skipBackfill) {
    annotated.setLiveBaseline?.(bounds.baselineAtMs ?? untilMs)
  } else if (bounds.maxLookbackMs !== undefined) {
    annotated.setHistoryLookbackMs?.(bounds.maxLookbackMs)
  }
}

export function notifyConnectorBackfillOutcome(
  connector: UserSessionConnector,
  committedIds: readonly Ref[],
  discardedIds: readonly Ref[],
): void {
  const annotated = connector as AnnotatedConnector
  if (discardedIds.length > 0) annotated.discardUncommittedChanges?.(discardedIds)
  if (committedIds.length > 0) annotated.commitObservedChanges?.(committedIds)
}

export function repairableGapWindowsBefore(
  gaps: readonly (Gap & { readonly stream?: string })[],
  stream: Ref,
  before: string,
): Array<{ readonly from: string; readonly to: string }> {
  const beforeMs = Date.parse(before)
  if (!Number.isFinite(beforeMs)) return []
  const last = new Date(beforeMs - 1).toISOString()
  const filtered = gaps
    .filter(g => g.stream === stream && g.reason !== INITIAL_HISTORY_CAP_GAP_REASON && g.from < before)
    .map(g => ({ from: g.from, to: g.to < last ? g.to : last }))
    .sort((a, b) => a.from.localeCompare(b.from))
  const windows: Array<{ from: string; to: string }> = []
  for (const w of filtered) {
    const prev = windows.at(-1)
    if (prev && w.from <= prev.to) {
      if (prev.to < w.to) prev.to = w.to
    } else {
      windows.push({ ...w })
    }
  }
  return windows
}

function buildFallbackBuiltinDeclaration(
  canonicalId: string,
  runnerName: string,
  trusted: boolean,
  localOnly: boolean,
): SourceDeclaration {
  const platform = canonicalId.split(/[.-]/u)[0] || runnerName.split(/[.-]/u)[0] || 'source'
  return {
    id: canonicalId,
    platform,
    name: canonicalId,
    version: '1.0.0',
    origin: 'builtin',
    transport: 'builtin_connector',
    configFields: [],
    itemSchema: {
      idField: 'id', statusField: 'status', refField: 'ref',
      titleField: 'title', bodyField: 'body', occurredAtField: 'occurredAt',
    },
    risk: { level: 'low', readOnly: true, allowedDomains: [], identityMode: 'owner', note: 'Built-in read-only source connector.' },
    trusted,
    localOnly,
    sessionProjection: { unit: 'per-connection', surface: 'builtin:feed', supportsOutboundReply: false, supportedActions: [] },
  }
}

export function ensureBuiltinConnectorDeclaration(params: {
  readonly db: DatabaseSync
  readonly owner: string
  readonly runnerName: string
  readonly connector: UserSessionConnector
  readonly registry?: DeclarativeSourceRegistry
  readonly trusted?: boolean
  readonly localOnly?: boolean
  readonly nowMs: number
}): RegisteredDeclaredSource | null {
  const { db, owner, runnerName, connector, trusted, localOnly, nowMs } = params
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='declared_sources'").get()) return null
  const meta = extractConnectorMeta(connector, runnerName)
  const effectiveLocalOnly = Boolean(localOnly ?? meta.localOnly ?? false)
  const effectiveTrusted = Boolean(trusted ?? meta.trusted ?? false)
  const decl = meta.declaration ?? buildFallbackBuiltinDeclaration(meta.sourceId, runnerName, effectiveTrusted, effectiveLocalOnly)
  const registry = params.registry ?? new DeclarativeSourceRegistry(db, { nowMs: () => nowMs })
  const reg = registry.ensureBuiltinRegistered(owner, decl, {
    trusted: effectiveTrusted,
    localOnly: effectiveLocalOnly,
    nowMs,
  })
  return reg
}

/**
 * Resolve LIVE canonical `(sourceId, trusted, localOnly)` from `declared_sources` at ingestion time (#3)
 * so policy updates (`PATCH /api/sources/:id/policy`) are ALWAYS authoritative (never reversed by connector defaults)!
 */
export function resolveLiveCanonicalSourcePolicy(
  db: DatabaseSync | undefined,
  owner: string,
  runnerName: string,
  connector: UserSessionConnector,
  fallback: { readonly trusted?: boolean; readonly localOnly?: boolean; readonly projectedLocalOnly?: boolean },
): { readonly sourceId: string; readonly trusted: boolean; readonly localOnly: boolean } {
  const meta = extractConnectorMeta(connector, runnerName)
  const connectorLocalOnly = Boolean((connector as AnnotatedConnector).localOnly || fallback.projectedLocalOnly)
  const liveRow = db ? lookupDeclaredRow(db, owner, runnerName, meta.sourceId) : undefined
  if (liveRow) {
    return {
      sourceId: String(liveRow.source_id),
      trusted: Number(liveRow.trusted) === 1,
      localOnly: Number(liveRow.local_only) === 1,
    }
  }
  return {
    sourceId: meta.sourceId,
    trusted: Boolean(fallback.trusted ?? meta.trusted ?? false),
    localOnly: Boolean((fallback.localOnly ?? meta.localOnly) || connectorLocalOnly),
  }
}

export function observedChangeToNormalizedItem(
  sourceId: string,
  connector: UserSessionConnector,
  row: Change,
  fallbackNowMs: number,
): NormalizedSourceItem {
  const projected = connector.projectPerception?.(row)
  const occurredAtMs = Date.parse(row.occurredAt) || fallbackNowMs
  if (projected && projected.kind === 'artifact') {
    const refs = projected.explicitRefs ?? []
    const attrStatus = projected.attributes?.lifecycleStatus ?? projected.state
    const status: SourceItemLifecycleStatus = normalizeItemStatus(
      attrStatus,
      { open: 'new', updated: 'progressed', closed: 'resolved' },
      projected.state === 'closed' ? 'resolved' : projected.state === 'updated' ? 'progressed' : 'new',
    )
    return {
      sourceId,
      id: projected.artifactKey || row.id,
      status,
      ref: refs[0] || projected.artifactKey || row.id,
      title: projected.title,
      ...(projected.summary ? { body: projected.summary } : {}),
      occurredAtMs,
      sessionKey: row.stream,
      ...(projected.authorId ? { counterpartRef: projected.authorId } : {}),
      ...(refs.length ? { crossRefs: [...refs] } : {}),
      attributes: { artifactKind: projected.artifactKind, state: projected.state, ...(projected.attributes ?? {}) },
    }
  }
  const block = row.content?.blocks[0]
  let parsed: Record<string, unknown> = {}
  if (block?.type === 'system') {
    try { parsed = JSON.parse(block.text) as Record<string, unknown> } catch { parsed = { text: block.text } }
  }
  const status = normalizeItemStatus(parsed.lifecycleStatus ?? parsed.status ?? parsed.state, undefined, 'new')
  const title = String(parsed.title ?? parsed.summary ?? parsed.subject ?? row.id)
  const body = typeof parsed.snippet === 'string' ? parsed.snippet : (typeof parsed.body === 'string' ? parsed.body : undefined)
  return {
    sourceId,
    id: String(parsed.id ?? parsed.uid ?? row.id),
    status,
    ref: String(parsed.ref ?? parsed.url ?? row.id),
    title,
    ...(body ? { body } : {}),
    occurredAtMs,
    sessionKey: row.stream,
    attributes: parsed,
  }
}

export function enqueueRunnerChangeToInbox(params: {
  readonly db?: DatabaseSync
  readonly inbox: UnifiedInbox
  readonly inboxRuntime?: InboxSourceRuntime
  readonly owner: string
  readonly sourceId: string
  readonly connector: UserSessionConnector
  readonly canonicalRow: Change
  readonly ownerRef: Ref
  readonly version: string
  readonly trusted?: boolean
  readonly localOnly?: boolean
  readonly live: boolean
  readonly receivedAtMs: number
}): void {
  const { db, inbox, inboxRuntime, owner, sourceId, connector, canonicalRow, ownerRef, version, trusted, localOnly, live, receivedAtMs } = params
  const receipt = { connector: sourceId, member: ownerRef, version, stream: canonicalRow.stream, event: canonicalRow.id, live }
  const projected = canonicalRow.kind === 'source.observed' ? connector.projectPerception?.(canonicalRow) : undefined
  const projectedLocalOnly = projected?.kind === 'artifact'
    && (projected.sensitivity === 'l4' || projected.audienceScope === 'local_private')
  // F6/F7/B2 (#3): Resolve live canonical policy from declared_sources on every ingested event!
  const policy = resolveLiveCanonicalSourcePolicy(db, owner, sourceId, connector, {
    trusted,
    localOnly,
    projectedLocalOnly,
  })

  if (canonicalRow.kind === 'source.observed') {
    const canonicalSourceId = policy.sourceId
    const item = observedChangeToNormalizedItem(canonicalSourceId, connector, canonicalRow, receivedAtMs)
    const declared = db && ensureBuiltinConnectorDeclaration({
      db, owner, runnerName: sourceId, connector, registry: inboxRuntime?.registry,
      trusted: policy.trusted, localOnly: policy.localOnly, nowMs: receivedAtMs,
    })
    const asksOwner = Boolean(declared && ownerActionFor(declared.declaration, item) === 'opens')
    const { entry } = inbox.enqueueNormalizedItem({
      owner, item, trusted: policy.trusted, localOnly: policy.localOnly, receivedAtMs, revision: String(canonicalRow.rev ?? ''),
      receipt: { ...receipt, ...(asksOwner ? { asksOwner } : {}) },
    })
    if (db && declared) {
      const bridge = inboxRuntime?.bridge ?? new SourceItemMatterBridge({
        registry: new DeclarativeSourceRegistry(db, { nowMs: () => receivedAtMs }),
        timers: new TimerService(db, { nowMs: () => receivedAtMs }),
        matterLedger: new UnifiedMatterLedger(db, { nowMs: () => receivedAtMs }),
        nowMs: () => receivedAtMs,
      })
      bridge.ingestItems(owner, canonicalSourceId, [item], { nowMs: receivedAtMs, inboxId: entry.inboxId })
    }
  } else {
    inbox.enqueueChatChange({
      owner,
      sourceId: policy.sourceId,
      change: canonicalRow,
      ownerRef,
      trusted: policy.trusted,
      localOnly: policy.localOnly,
      live,
      receivedAtMs,
      receipt,
    })
  }
  inboxRuntime?.notifyEnqueued()
}

export function duplicateOfficialIdsForBatch(
  store: Store,
  nowMs: number,
  rows: readonly Change[],
  mapped: readonly Ref[],
): Set<Ref> {
  const duplicates = new Set<Ref>()
  const groups = new Map<string, { platform: string; officialStream: Ref; canonicalStream: Ref; items: Change[]; maxMs: number }>()
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    const canonicalStream = mapped[i]!
    let platform = ''
    try { platform = parseRef(row.id).platform } catch { continue }
    const hook = store.context.sourceHooks.dedupe.get(platform)
    if (!hook) continue
    let officialStream: Ref | null = null
    let itemForReconcile = row
    if (row.stream !== canonicalStream) {
      officialStream = row.stream
    } else if (hook.resolveOfficialCandidate) {
      const candidate = hook.resolveOfficialCandidate(row, canonicalStream)
      if (candidate) { officialStream = candidate.officialStream; itemForReconcile = candidate.item }
    }
    if (!officialStream) continue
    const key = `${platform}\0${officialStream}\0${canonicalStream}`
    const ms = Date.parse(row.occurredAt)
    const group = groups.get(key)
    if (group) {
      group.items.push(itemForReconcile)
      if (Number.isFinite(ms) && ms > group.maxMs) group.maxMs = ms
    } else {
      groups.set(key, { platform, officialStream, canonicalStream, items: [itemForReconcile], maxMs: Number.isFinite(ms) ? ms : nowMs })
    }
  }
  for (const group of groups.values()) {
    const hook = store.context.sourceHooks.dedupe.get(group.platform)
    if (!hook) continue
    const existingNative = store.messages(group.canonicalStream, Math.max(50, group.items.length * 4), { time: new Date(group.maxMs + 2_000).toISOString(), id: '\uffff' })
      .items.filter(m => hook.isNativeMessage ? hook.isNativeMessage(m) : true)
    if (!existingNative.length) continue
    const result = hook.reconcile(existingNative, group.items, new Map([[group.officialStream, group.canonicalStream]]))
    for (const match of result.skippedDuplicates) duplicates.add(match.officialId)
  }
  return duplicates
}

export function isCursorExpiredError(error: unknown): boolean {
  if (error instanceof WatchCursorExpired) return true
  if (!error || typeof error !== 'object') return false
  const rec = error as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown }
  if (rec.status === 410 || rec.statusCode === 410 || rec.code === 410 || rec.code === '410') return true
  if (typeof rec.message === 'string') {
    const lower = rec.message.toLowerCase()
    if (lower.includes('410') || lower.includes('cursor expired') || lower.includes('cursor_expired')) return true
  }
  return false
}

export function persistCursorV2(
  db: DatabaseSync | undefined,
  cursorSource: string,
  streamKey: Ref,
  cursor: { watermark: string; cursor?: string },
  updatedAtMs: number,
): void {
  if (!db) return
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_cursors_v2'").get()) return
  db.prepare('INSERT OR REPLACE INTO sync_cursors_v2(connector_id, stream_key, cursor_json, updated_at) VALUES (?, ?, ?, ?)')
    .run(cursorSource, streamKey, JSON.stringify(cursor), updatedAtMs)
}

export function isHookBusInstance(value: unknown): value is HookBus {
  return Boolean(
    value
    && typeof value === 'object'
    && typeof (value as HookBus).emit === 'function'
    && typeof (value as HookBus).register === 'function',
  )
}

export function pollBackoffMs(interval: number | undefined, failures: number, defaultPollModeIntervalMs = 60_000): number {
  const base = interval !== undefined && Number.isFinite(interval) && interval >= 1
    ? Math.floor(interval) : defaultPollModeIntervalMs
  return Math.min(base * 2 ** Math.min(failures, 5), Math.max(base * 8, 5 * 60_000))
}

export function authorizationFailed(error: unknown): boolean {
  return error instanceof ConnectorSetupError && (error.status === 401 || error.status === 403)
}

export function hasReadingArchiveInit(
  db: DatabaseSync,
  key: readonly [owner: string, source: string, member: Ref, version: string, stream: Ref] | undefined,
): boolean {
  if (!key) return true
  return Boolean(db.prepare(`SELECT 1 FROM reading_archives
    WHERE owner=? AND source=? AND member=? AND version=? AND stream=?`).get(...key))
}

export function markReadingArchiveInit(
  db: DatabaseSync,
  key: readonly [owner: string, source: string, member: Ref, version: string, stream: Ref] | undefined,
  scannedAtMs: number,
): void {
  if (!key) return
  db.prepare(`INSERT OR IGNORE INTO reading_archives
    (owner,source,member,version,stream,scanned_at) VALUES(?,?,?,?,?,?)`).run(...key, scannedAtMs)
}
