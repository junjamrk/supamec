import type { DatabaseSync } from 'node:sqlite'
import type { NormalizedSourceItem, SourceDeclaration, SourceItemLifecycleStatus } from './declarative-source-schema.ts'
import { parseRef, type Change, type Ref, changeSchema, type Conversation } from '../domain.ts'
import type { HookBus } from '../hooks/bus.ts'
import {
  WatchCursorExpired,
  type Clock,
  type Gap,
  type UserSessionConnector,
  type Link,
  unverifiedLocalGap,
} from '../ports.ts'
import { ConnectorSetupError } from './manifest.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { TimerService } from '../proactivity/scheduler/timers.ts'
import { type ApiEvent, connectorStatus } from '../api/schemas.ts'
import type { EventMailboxStore, IngestMailboxEventInput } from '../storage/event-mailbox.ts'
import type { SensorBus } from './sensor-bus.ts'
import type { Store } from '../storage/store.ts'
import { ownerActionFor } from './declarative-source-schema.ts'
import { DeclarativeSourceRegistry, normalizeItemStatus, type RegisteredDeclaredSource } from './declarative-source.ts'
import type { InboxSourceRuntime } from './inbox-runtime.ts'
import { SourceItemMatterBridge } from './matter-bridge.ts'
import type { UnifiedInbox } from './unified-inbox.ts'
import { withdrawal } from '../storage/message-context.ts'
import {
  type ResolvedHistoryBounds,
  lookupDeclaredRow,
  resolveDeclaredHistoryBounds,
  syncSourceHistoryGrantVersion,
  recordSourceHistoryBaseline,
  consumeSourceHistoryBudget,
  markSourceHistoryCompleted,
} from './source-history.ts'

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

const overlapMs = 60_000
const replayWindowMs = 3_600_000
const pollMs = 5_000

interface ScanOptions {
  forward?: { watermark: string, cursor?: string }
  baselineOnly?: boolean
  maxItems?: number
  budgetTracking?: { resolvedSourceId: string; fallbackMaxItems: number }
  continues?: boolean
}

interface Session {
  abort: AbortController
  reader?: AsyncIterator<Change>
  catchingUp: boolean
  buffer?: Change[]
  done?: Promise<void>
}

export class SourceRunner {
  readonly name: string
  onConnectionChange?: () => void
  private connector: UserSessionConnector & SourceSyncDescriptorOverrides; private clock: Clock; private store: Store
  private publish: (event: ApiEvent) => void; private onArchived?: OnArchivedChange
  private onRegistered?: (source:string,member:Ref,stream:Ref,version:string)=>void
  private privateEvents?: SourceRunnerConfig['privateEvents']
  private hookBus?: HookBus
  /** When the poll that caught up began. A poll finds what is new since then, however late the source shows it. */
  private caughtUpAt = Number.POSITIVE_INFINITY
  private configuredInitialSyncMode?: InitialSyncMode
  private mailbox?: EventMailboxStore
  private unifiedInbox?: UnifiedInbox
  private inboxRuntime?: InboxSourceRuntime
  private canonicalSourceId?: string
  private trustedSource?: boolean
  private localOnlySource?: boolean
  private configuredOwner?: string
  private accountId = 'default'
  private expectedGrant?: SourceRunnerOptions['expectedGrant']
  private sensorBus?: SensorBus
  private initialSyncCompleted = false
  private readonly audience = new Map<Ref, Conversation['kind']>()
  private aliases = new Map<Ref, Ref>(); private people = new Set<Ref>(); private session?: Session
  private cancelPoll?: () => void; private checking?: Promise<void>; private stopped = false; private expiredCursor = false
  private link: Link = 'offline'; private error?: string; private repairAfter = 0; private repairIndex = 0
  private consecutiveFailures = 0; private lostSince?: string; private lastStatus?: string
  private sessionOwner?: Ref; private grantVersion?: string; private cursorSource: string
  available(stream:Ref,member:Ref,version:string,from:string) {
    return this.sessionOwner===member && this.grantVersion===version && this.connectionStatus().ready &&
      !this.store.gaps(this.cursorSource).some(g=>(!g.stream || g.stream===stream) && g.to>=from)
  }

  constructor(config: SourceRunnerConfig)
  constructor(
    name: string,
    connector: UserSessionConnector & SourceSyncDescriptorOverrides,
    clock: Clock,
    store: Store,
    publish: (event: ApiEvent) => void,
    onArchived?: OnArchivedChange,
    onRegistered?: SourceRunner['onRegistered'],
    privateEvents?: SourceRunner['privateEvents'],
    hookBusOrOptions?: HookBus | SourceRunnerOptions,
    options?: SourceRunnerOptions,
  )
  constructor(
    nameOrConfig: string | SourceRunnerConfig,
    connector?: UserSessionConnector & SourceSyncDescriptorOverrides,
    clock?: Clock,
    store?: Store,
    publish?: (event: ApiEvent) => void,
    onArchived?: OnArchivedChange,
    onRegistered?: SourceRunner['onRegistered'],
    privateEvents?: SourceRunner['privateEvents'],
    hookBusOrOptions?: HookBus | SourceRunnerOptions,
    options?: SourceRunnerOptions,
  ) {
    if (typeof nameOrConfig === 'object' && nameOrConfig !== null) {
      this.name = nameOrConfig.name
      this.cursorSource = nameOrConfig.name
      this.connector = nameOrConfig.connector
      this.clock = nameOrConfig.clock
      this.store = nameOrConfig.store
      this.publish = nameOrConfig.publish
      this.onArchived = nameOrConfig.onArchived
      this.onRegistered = nameOrConfig.onRegistered
      this.privateEvents = nameOrConfig.privateEvents
      this.applyOptions(nameOrConfig)
      return
    }
    this.name = nameOrConfig
    this.cursorSource = nameOrConfig
    this.connector = connector!
    this.clock = clock!
    this.store = store!
    this.publish = publish!
    this.onArchived = onArchived
    this.onRegistered = onRegistered
    this.privateEvents = privateEvents
    if (isHookBusInstance(hookBusOrOptions)) {
      this.hookBus = hookBusOrOptions
      if (options) this.applyOptions(options)
    } else {
      if (hookBusOrOptions) this.applyOptions(hookBusOrOptions)
      if (options) this.applyOptions(options)
    }
  }
  private applyOptions(opts: SourceRunnerOptions) {
    if (opts.hookBus !== undefined) this.hookBus = opts.hookBus
    if (opts.initialSyncMode !== undefined) this.configuredInitialSyncMode = opts.initialSyncMode
    if (opts.mailbox !== undefined) this.mailbox = opts.mailbox
    if (opts.inboxRuntime !== undefined) {
      this.inboxRuntime = opts.inboxRuntime
      this.unifiedInbox ??= opts.inboxRuntime.inbox
    }
    if (opts.unifiedInbox !== undefined) this.unifiedInbox = opts.unifiedInbox
    if (opts.canonicalSourceId !== undefined) this.canonicalSourceId = opts.canonicalSourceId
    if (opts.trustedSource !== undefined) this.trustedSource = opts.trustedSource
    if (opts.localOnlySource !== undefined) this.localOnlySource = opts.localOnlySource
    if (opts.owner !== undefined) this.configuredOwner = opts.owner
    if (opts.accountId !== undefined) this.accountId = opts.accountId.trim() || 'default'
    if (opts.expectedGrant) this.expectedGrant = opts.expectedGrant
    if (opts.sensorBus !== undefined) this.sensorBus = opts.sensorBus
  }
  get initialSyncMode(): InitialSyncMode {
    const perSource = this.connector.initialSyncMode
      ?? this.connector.descriptor?.initialSyncMode
      ?? this.connector.options?.initialSyncMode
    if (perSource === 'baseline_only' || perSource === 'backfill') return perSource
    if (this.configuredInitialSyncMode === 'baseline_only' || this.configuredInitialSyncMode === 'backfill') {
      return this.configuredInitialSyncMode
    }
    return 'backfill'
  }
  private effectiveOwner(): string {
    const explicit = this.configuredOwner?.trim()
    if (explicit) return explicit
    return this.sessionOwner ?? 'default'
  }
  private isCursorExpiredError(error: unknown): boolean { return isCursorExpiredError(error) }
  private isAlreadyHandledInMailbox(logicalEventKey: string): boolean {
    if (!this.mailbox) return false
    const owner = this.effectiveOwner()
    const primary = this.mailbox.getByLogicalKey(owner, this.name, logicalEventKey, this.accountId)
    if (primary && primary.status !== 'failed') return true
    if (this.sessionOwner && this.sessionOwner !== this.accountId) {
      const bySession = this.mailbox.getByLogicalKey(owner, this.name, logicalEventKey, this.sessionOwner)
      if (bySession && bySession.status !== 'failed') return true
    }
    return false
  }
  private persistCursorV2(streamKey: Ref, cursor: { watermark: string, cursor?: string }, updatedAtMs: number) {
    persistCursorV2(this.store.rawDb, this.cursorSource, streamKey, cursor, updatedAtMs)
  }
  private emitIngestedHook(change: Change, receivedAtMs: number) {
    if (!this.hookBus) return
    void this.hookBus.emit('onEventIngested', { source: this.name, stream: change.stream, change, receivedAt: receivedAtMs }).catch(() => {})
  }
  /** The lane of a message is decided here, once. An edit keeps the lane of what it replaces. */
  private ingest(row: Change, canonical: Ref, arrivedLive: boolean, at: string,
    { suppressWake = false, pushed = false, reported = false } = {}): { inserted: boolean; shouldWake: boolean } {
    const owner = this.sessionOwner
    const target = withdrawal(row, this.store.context.sourceHooks)
    const live = arrivedLive || row.kind === 'message.edited' && !!target && !!owner && !!this.grantVersion &&
      this.store.chats.arrivedLive(this.effectiveOwner(), this.name, owner, this.grantVersion, target)
    const alreadyInMailbox = this.isAlreadyHandledInMailbox(row.id)
    let firstReceipt = false
    const inserted = this.store.ingest(
      this.name,
      row,
      canonical,
      pushed,
      at,
      owner,
      this.cursorSource,
      () => { firstReceipt = true },
      this.connector.watchResume !== 'history',
    )
    const shouldWake = !suppressWake && inserted && !alreadyInMailbox
    // A second verified receipt must survive removal of the first source, without a second wake.
    if (this.mailbox && (shouldWake || (firstReceipt && !suppressWake && !alreadyInMailbox))) {
      const receipt: IngestMailboxEventInput = {
        owner: this.effectiveOwner(),
        sourceId: this.name,
        accountId: this.accountId,
        logicalEventKey: row.id,
        streamRef: canonical,
        trustOrigin: row.isSelf ? 'owner_trusted' : 'external_untrusted',
        status: shouldWake ? 'ingested' : 'baseline_skipped',
        ...(!shouldWake && { routeDecision: 'shared_receipt' }),
        payload: { ...row, stream: canonical },
        nowMs: Date.parse(at),
      }
      this.mailbox.ingestOrGet(receipt)
    }
    if (shouldWake && firstReceipt && owner && this.grantVersion) {
      this.onArchived?.(this.name, owner, { ...row, stream: canonical }, Date.parse(at), this.grantVersion, live)
    }
    if (this.unifiedInbox && shouldWake && owner && this.grantVersion) {
      enqueueRunnerChangeToInbox({
        db: this.store.rawDb, inbox: this.unifiedInbox, inboxRuntime: this.inboxRuntime,
        owner: this.effectiveOwner(), sourceId: this.name, connector: this.connector,
        canonicalRow: { ...row, stream: canonical }, ownerRef: owner, version: this.grantVersion,
        trusted: this.trustedSource, localOnly: this.localOnlySource, live, receivedAtMs: Date.parse(at),
      })
    }
    if (shouldWake && owner && this.grantVersion && target) {
      this.privateEvents?.withdrawn(this.name, owner, canonical, this.grantVersion, target, row.id, live)
    }
    // Sent again under the same id with new text: handled like any edit the source reports itself.
    const edit = inserted || reported ? undefined : this.store.archive.resentEdit(row, at)
    // A synthetic edit must never advance the wire cursor.
    if (edit) return this.ingest(edit, canonical, live, at, { suppressWake })
    return { inserted, shouldWake }
  }
  get isPrivate() { return this.connector.archiveAccess === 'private' }
  private get isPollMode() { return this.connector.deliveryMode === 'poll' }
  private get managedPoll() { return this.expectedGrant !== undefined && this.isPollMode }
  private get finished() { return this.stopped || (this.expectedGrant !== undefined && this.link === 'revoked') }
  connectionStatus() {
    return { link: this.link, ready: !this.stopped && !!this.session && !this.session.catchingUp && !this.error && this.link === 'online' }
  }
  feedStatus() {
    const gaps=this.store.gaps(this.cursorSource)
    return {name:this.name, ...this.connectionStatus(),
      openGaps:gaps.length,localVerification:gaps.some(g=>g.reason===unverifiedLocalGap)}
  }
  status() {
    return connectorStatus.parse({ name: this.name, link: this.link, gaps: this.store.gaps(this.cursorSource), error: this.error })
  }
  private parseChange(value: unknown): Change {
    const row = changeSchema.parse(value)
    if (row.kind === 'source.observed' && !this.connector.projectPerception) {
      throw new Error('source.observed requires a semantic projection on the connector')
    }
    return row
  }
  private async sameSession() {
    const member=await this.connector.me()
    const same = member.owner === this.sessionOwner && member.grantVersion === this.grantVersion
    if (!same && this.expectedGrant) throw new ConnectorSetupError(401, 'Source grant changed during receipt')
    return same
  }
  private async verifySession() {
    if (this.stopped || !await this.sameSession() || this.stopped) throw new WatchCursorExpired('Connector session changed during receipt')
  }
  private announce() {
    if (this.stopped) return
    this.onConnectionChange?.()
    const data = this.status(), serialized = JSON.stringify(data)
    if (serialized !== this.lastStatus) this.publish({ type: 'connector.status', data })
    this.lastStatus = serialized
  }
  private async registerPerson(ref: Ref) {
    if (this.people.has(ref)) return
    const person = await this.connector.participant?.(ref)
    if (person) {
      await this.verifySession()
      this.store.participant(person, this.clock.now().toISOString())
      this.store.archive.label({connector:this.name,sessionOwner:this.sessionOwner!},person.ref,person.displayName)
    }
    if (person || !this.connector.participant) this.people.add(ref)
  }
  private async register(alias: Ref): Promise<Ref> {
    const cached = this.aliases.get(alias)
    if (cached) return cached
    const canonical = await this.connector.resolve(alias) ?? alias
    const metadata = await this.connector.conversation?.(canonical)
    if (metadata && metadata.ref !== canonical) throw new Error('Conversation metadata does not belong to stream')
    if (metadata) this.audience.set(canonical, metadata.kind)
    const known = metadata ?? { ref: canonical, title: canonical, kind: 'group' as const }
    for (const ref of known.members ?? []) await this.registerPerson(ref)
    await this.verifySession()
    this.store.directory(alias, known, this.clock.now().toISOString())
    this.store.archive.label({connector:this.name,sessionOwner:this.sessionOwner!},known.ref,known.title)
    if (this.sessionOwner && this.grantVersion && !(this.managedPoll && this.session?.catchingUp)) {
      this.onRegistered?.(this.name, this.sessionOwner, canonical, this.grantVersion)
    }
    this.aliases.set(alias, canonical)
    return canonical
  }
  private resolveAudience(row: Change, canonical: Ref) {
    if (row.kind === 'source.observed') return
    const kind = this.audience.get(canonical)
    if (!kind) return
    if (row.conversationKind && kind !== row.conversationKind) throw new Error('Conflicting conversation audience')
    row.conversationKind = kind
  }
  private duplicateOfficialIdsForBatch(rows: readonly Change[], mapped: readonly Ref[]): Set<Ref> {
    return duplicateOfficialIdsForBatch(this.store, this.clock.now().getTime(), rows, mapped)
  }
  private async live(row: Change) {
    const stream = await this.register(row.stream)
    this.resolveAudience(row, stream)
    await this.registerPerson(row.author)
    await this.verifySession()
    if (!this.session || this.session.abort.signal.aborted || this.stopped) return
    const duplicates = this.duplicateOfficialIdsForBatch([row], [stream])
    if (duplicates.has(row.id)) return
    const at = this.clock.now().toISOString()
    const canonicalChange = { ...row, stream }
    const { shouldWake } = this.store.transaction(() => this.ingest(row, stream, true, at, { pushed: true }))
    if (shouldWake) {
      const receivedAtMs = Date.parse(at)
      this.sensorBus?.enqueueInbound(stream, canonicalChange, this.name)
      this.publish({ type: 'change.ingested', data: canonicalChange })
      this.emitIngestedHook(canonicalChange, receivedAtMs)
    }
  }
  private async consume(session: Session) {
    if (!session.reader) return
    try {
      while (!session.abort.signal.aborted) {
        const item = await session.reader.next()
        if (item.done || session.abort.signal.aborted) break
        const row = this.parseChange(item.value)
        if (session.buffer) session.buffer.push(row)
        else await this.live(row)
      }
      if (!session.abort.signal.aborted) this.error = 'Watch ended'
    } catch (error) {
      if (!session.abort.signal.aborted) {
        this.error = String(error)
        this.expiredCursor = this.isCursorExpiredError(error)
      }
    } finally {
      if (this.session === session && !session.abort.signal.aborted) {
        this.link = 'degraded'
        this.recordInterruption()
        this.announce()
      }
    }
  }
  private recordInterruption() {
    if (this.isPollMode) return
    if (this.connector.archiveAccess !== 'private' || !this.sessionOwner || !this.aliases.size) return
    const now = this.clock.now().toISOString()
    this.lostSince ??= now
    this.store.transaction(() => {
      for (const stream of new Set(this.aliases.values())) {
        this.store.gap(this.cursorSource, stream, {from:this.lostSince!, to:now, reason:'Live feed interrupted'}, now)
      }
    })
  }
  private async disconnect() {
    const session = this.session
    if (!session) return
    this.session = undefined
    this.onConnectionChange?.()
    session.abort.abort()
    try { await session.reader?.return?.() } finally { await session.done }
  }
  private get archiveAll() {
    return !!this.expectedGrant || !!(this.onArchived && this.store.context.services.readingLane)
  }
  private resolveHistoryBounds(): ResolvedHistoryBounds {
    const canonicalId = this.canonicalSourceId ?? extractConnectorMeta(this.connector, this.name).sourceId
    return resolveDeclaredHistoryBounds(this.store.rawDb, this.effectiveOwner(), this.name, canonicalId)
  }
  private async backfill(canonical: Ref, until: string, baselineOnly = false) {
    const saved = this.store.checkpoint(this.cursorSource, canonical)
    const bounds = this.resolveHistoryBounds()
    const untilMs = Date.parse(until)
    const archive = this.archiveAll && this.sessionOwner && this.grantVersion
      ? [this.effectiveOwner(), this.name, this.sessionOwner, this.grantVersion, canonical] as const : undefined
    const hasArchiveInit = hasReadingArchiveInit(this.store.rawDb, archive)
    const markArchiveInit = () => {
      if (archive && !hasArchiveInit && !this.stopped) markReadingArchiveInit(this.store.rawDb, archive, this.clock.now().getTime())
    }
    if (bounds.skipBackfill) {
      // B6 (#1/#8): Never mark reading_archives completed while declined/pending so later owner approval can still backfill!
      if (!saved) {
        if (bounds.baselineAtMs == null || bounds.baselineAtMs >= untilMs) {
          this.store.transaction(() => {
            this.store.finishPage(this.cursorSource, canonical, [], until, undefined, until, until)
            recordSourceHistoryBaseline(this.store.rawDb, this.effectiveOwner(), bounds.resolvedSourceId, untilMs, this.grantVersion, untilMs)
          })
          return []
        }
        const newStreamFrom = new Date(bounds.baselineAtMs).toISOString()
        const { history } = await this.connector.probe(canonical)
        if (history === 'none') { await this.verifySession(); return [] }
        await this.scan(canonical, newStreamFrom, until, { forward: { watermark: newStreamFrom }, baselineOnly })
        return []
      }
      const liveFromMs = Math.max(bounds.baselineAtMs ?? 0, Date.parse(saved.source_updated_at) - overlapMs)
      if (liveFromMs >= untilMs) return []
      const { history } = await this.connector.probe(canonical)
      if (history === 'none') { await this.verifySession(); return [] }
      await this.scan(canonical, new Date(liveFromMs).toISOString(), until, {
        forward: { watermark: saved.source_updated_at, cursor: saved.cursor ?? undefined }, baselineOnly, continues: true,
      })
      return []
    }
    const extend = Boolean(archive && !hasArchiveInit)
    const isApprovedInitial = bounds.status === 'approved'
    const isCompletedNewLive = bounds.status === 'completed' && !saved
    const isInitialBackfill = !isCompletedNewLive && (isApprovedInitial || !saved || (extend && bounds.status !== 'completed'))
    const lookbackMs = bounds.maxLookbackMs ?? this.connector.initialHistoryMs
    const first = lookbackMs !== undefined ? untilMs - lookbackMs : 0
    const initialFrom = new Date(Math.max(0, first)).toISOString()
    if (isInitialBackfill && isApprovedInitial && bounds.remainingItems === 0) {
      // Cross-stream history budget exhausted (#2/#8): still scan live window >= baselineAtMs when present!
      if (bounds.baselineAtMs != null && bounds.baselineAtMs < untilMs) {
        const baselineIso = new Date(bounds.baselineAtMs).toISOString()
        const { history } = await this.connector.probe(canonical)
        if (history !== 'none') {
          if (initialFrom < baselineIso) {
            this.store.transaction(() => this.store.gap(this.cursorSource, canonical, { from: initialFrom, to: baselineIso, reason: INITIAL_HISTORY_CAP_GAP_REASON }, until))
          }
          await this.scan(canonical, baselineIso, until, {
            forward: { watermark: saved?.source_updated_at ?? baselineIso, cursor: saved?.cursor ?? undefined }, baselineOnly,
          })
          markArchiveInit()
          return []
        }
      }
      this.store.transaction(() => this.store.finishPage(this.cursorSource, canonical,
        [{ from: initialFrom, to: until, reason: INITIAL_HISTORY_CAP_GAP_REASON }], until, undefined, until, undefined))
      markArchiveInit()
      return []
    }
    const minIncrementalMs = bounds.baselineAtMs ?? 0
    const from = isCompletedNewLive
      ? new Date(minIncrementalMs > 0 ? minIncrementalMs : Math.max(0, first)).toISOString()
      : (isInitialBackfill ? initialFrom : new Date(Math.max(minIncrementalMs, Date.parse(saved!.source_updated_at) - overlapMs)).toISOString())
    const scanMaxItems = isInitialBackfill ? (bounds.remainingItems ?? bounds.maxItems) : undefined
    const budgetTracking = isInitialBackfill && bounds.declaredRowExists && scanMaxItems !== undefined
      ? { resolvedSourceId: bounds.resolvedSourceId, fallbackMaxItems: bounds.maxItems ?? scanMaxItems }
      : undefined
    const { history } = await this.connector.probe(canonical)
    if (history === 'none') {
      await this.verifySession()
      this.store.transaction(() => this.store.finishPage(this.cursorSource, canonical,
        [{ from, to: until, reason: 'history unavailable' }], until, undefined, until, from))
      return []
    }
    try {
      await this.scan(canonical, from, until, {
        forward: { watermark: saved?.source_updated_at ?? from, cursor: saved?.cursor ?? undefined },
        baselineOnly, maxItems: scanMaxItems, budgetTracking, continues: !isInitialBackfill && !isCompletedNewLive,
      })
    } catch (error) {
      if (this.stopped || !this.isCursorExpiredError(error)) throw error
      await this.scan(canonical, initialFrom, until, {
        forward: { watermark: initialFrom }, baselineOnly, maxItems: scanMaxItems, budgetTracking,
      })
    }
    markArchiveInit()
    return repairableGapWindowsBefore(this.store.gaps(this.cursorSource), canonical, from)
  }
  private async scan(canonical: Ref, from: string, until: string, options: ScanOptions = {}) {
    const { forward, baselineOnly, maxItems, budgetTracking, continues } = options
    const replay = continues && !forward
    // A scan that continues the last one finds what the source did not show then. Any other also finds what was there before.
    const arrivedLive = (row: Change) => this.isPollMode && Number.isFinite(this.caughtUpAt) &&
      (continues || Date.parse(row.occurredAt) >= this.caughtUpAt)
    const reported = new Map<string, Gap>()
    let page: string | undefined, cursor = forward?.cursor, scannedItems = 0
    const pages = new Set<string>()
    do {
      const result = await this.connector.backfill(canonical, from, until, page)
      if (result.next) {
        if (pages.has(result.next)) throw new Error('Source history pagination did not advance')
        pages.add(result.next)
      }
      for (const gap of result.gaps) reported.set(JSON.stringify([gap.from, gap.to, gap.reason]), gap)
      const remaining = maxItems !== undefined ? Math.max(0, maxItems - scannedItems) : result.items.length
      const sliced = maxItems !== undefined ? result.items.slice(0, remaining) : result.items
      const discarded = maxItems !== undefined && sliced.length < result.items.length ? result.items.slice(sliced.length) : []
      const truncatedInPage = discarded.length > 0
      const rows = sliced.map(row => this.parseChange(row))
        .filter(row => !replay || (row.occurredAt >= from && row.occurredAt <= until))
      scannedItems += rows.length
      const hitItemCap = maxItems !== undefined && scannedItems >= maxItems && (truncatedInPage || Boolean(result.next))
      if (hitItemCap) {
        const capGap: Gap = { from, to: until, reason: INITIAL_HISTORY_CAP_GAP_REASON }
        reported.set(JSON.stringify([capGap.from, capGap.to, capGap.reason]), capGap)
      }
      const mapped: Ref[] = []
      for (const row of rows) {
        const canonical = await this.register(row.stream)
        this.resolveAudience(row, canonical)
        mapped.push(canonical)
        await this.registerPerson(row.author)
      }
      await this.verifySession()
      const duplicateOfficialIds = this.duplicateOfficialIdsForBatch(rows, mapped)
      // An overlapping page may repeat the original post alongside its native
      // edit. A synthetic edit dated at receipt would obscure the actual revision.
      const revised = new Set(rows.flatMap(row => row.kind === 'message.edited' && row.target && row.content
        ? [JSON.stringify([row.stream, row.author, row.target])] : []))
      const at = this.clock.now().toISOString()
      const receivedAtMs = Date.parse(at)
      const added = this.store.transaction(() => {
        const events: Change[] = []
        const baselineEntries: Omit<IngestMailboxEventInput, 'status' | 'routeDecision'>[] = []
        rows.forEach((row, i) => {
          const stream = mapped[i]!
          const canonicalRow = { ...row, stream }
          if (!duplicateOfficialIds.has(row.id)) {
            // An old window may contain the original but not its later edit. It cannot establish a new revision.
            const reported = row.kind === 'message.created' && (replay || revised.has(JSON.stringify([row.stream, row.author, row.id])))
            const { shouldWake } = this.ingest(row, stream, arrivedLive(row), at, { suppressWake: baselineOnly, reported })
            if (baselineOnly) {
              baselineEntries.push({
                owner: this.effectiveOwner(),
                sourceId: this.name,
                accountId: this.accountId,
                logicalEventKey: row.id,
                streamRef: stream,
                trustOrigin: row.isSelf ? 'owner_trusted' : 'external_untrusted',
                payload: canonicalRow,
                nowMs: receivedAtMs,
              })
            } else if (shouldWake) {
              events.push(canonicalRow)
            }
          }
          cursor = row.cursor ?? cursor
        })
        if (baselineOnly && this.mailbox && baselineEntries.length > 0) {
          this.mailbox.recordBaselineBatch(baselineEntries, receivedAtMs)
        }
        const hasMorePages = Boolean(result.next) && !hitItemCap
        const gaps = hasMorePages ? result.gaps : [...reported.values()]
        const completedFrom = hasMorePages || hitItemCap ? undefined : from
        if (forward) {
          // Until the last page succeeds only the previous window is known complete.
          const nextWatermark = hasMorePages ? forward.watermark : until
          this.store.finishPage(this.cursorSource, canonical, gaps, nextWatermark, cursor, at, completedFrom)
          this.persistCursorV2(canonical, { watermark: nextWatermark, ...(cursor !== undefined ? { cursor } : {}) }, receivedAtMs)
        } else {
          // A historical row's opaque cursor cannot supersede the forward checkpoint.
          this.store.recordPageGaps(this.cursorSource, canonical, gaps, until, at, completedFrom)
        }
        if (budgetTracking && rows.length > 0) {
          consumeSourceHistoryBudget(this.store.rawDb, this.effectiveOwner(), budgetTracking.resolvedSourceId, rows.length, budgetTracking.fallbackMaxItems, receivedAtMs)
        }
        // F7 (#5/#16): Persist connector item state atomically INSIDE the checkpoint SQLite transaction!
        notifyConnectorBackfillOutcome(this.connector, rows.map(r => r.id), discarded.map(r => r.id))
        return events
      })
      for (const data of added) {
        this.sensorBus?.enqueueInbound(data.stream, data, this.name)
        this.publish({ type: 'change.ingested', data })
        this.emitIngestedHook(data, receivedAtMs)
      }
      page = hitItemCap ? undefined : result.next
    } while (page && !this.stopped)
  }
  private async collectStreams(until: string, allowAllHistory = this.archiveAll): Promise<Set<Ref>> {
    const streams = new Set<Ref>()
    const pages = new Set<string>()
    let page: string | undefined
    do {
      const result = await this.connector.streams(page, allowAllHistory)
      if (result.next) {
        if (pages.has(result.next)) throw new Error('Source list pagination did not advance')
        pages.add(result.next)
      }
      await this.verifySession()
      if (result.gaps.length) this.store.transaction(() => {
        for (const gap of result.gaps) this.store.gap(this.cursorSource, '', gap, until)
      })
      for (const alias of result.items) streams.add(await this.register(alias))
      page = result.next
    } while (page && !this.stopped)
    return streams
  }
  private async connect() {
    if (this.lostSince) this.recordInterruption()
    this.lostSince = undefined
    const member = await this.connector.me()
    const expected = this.expectedGrant
    if (expected && (member.owner !== expected.owner || member.grantVersion !== expected.grantVersion)) {
      this.link = 'revoked'
      this.error = 'Source grant changed before subscription'
      return
    }
    this.sessionOwner=member.owner
    this.grantVersion=member.grantVersion
    this.cursorSource=this.store.accountCheckpoint(this.name,member.owner)
    this.caughtUpAt = Number.POSITIVE_INFINITY
    const until = this.clock.now().toISOString()
    const abort = new AbortController()
    let session: Session
    if (this.isPollMode) {
      session = { abort, catchingUp: true }
      this.session = session
    } else {
      const cursor = this.expiredCursor ? undefined : this.store.checkpoint(this.cursorSource)?.cursor ?? undefined
      const coldBaselineConnect = !this.initialSyncCompleted && this.initialSyncMode === 'baseline_only' && !cursor
      this.expiredCursor = false
      let reader: AsyncIterator<Change>
      try { reader = this.connector.watch(cursor, abort.signal)[Symbol.asyncIterator]() }
      catch (error) {
        if (!cursor || !this.isCursorExpiredError(error)) throw error
        reader = this.connector.watch(undefined, abort.signal)[Symbol.asyncIterator]()
      }
      // A source without a resume token may commit verified pushes while backfill is running.
      // Only completed history pages advance that stream's coverage checkpoint.
      session = {
        abort,
        catchingUp: true,
        buffer: (this.connector.watchResume === 'history' && !coldBaselineConnect) ? undefined : [],
        reader,
      }
      this.session = session
      session.done = this.consume(session)
    }
    this.aliases.clear()
    this.audience.clear()
    this.people.clear()
    if (this.connector.projectPerception) {
      ensureBuiltinConnectorDeclaration({
        db: this.store.rawDb, owner: this.effectiveOwner(), runnerName: this.name, connector: this.connector,
        registry: this.inboxRuntime?.registry, trusted: this.trustedSource, localOnly: this.localOnlySource,
        nowMs: Date.parse(until),
      })
    }
    const canonicalMetaId = this.canonicalSourceId ?? extractConnectorMeta(this.connector, this.name).sourceId
    syncSourceHistoryGrantVersion(this.store.rawDb, this.effectiveOwner(), this.name, canonicalMetaId, this.grantVersion, Date.parse(until))
    const connectBounds = this.resolveHistoryBounds()
    attachConnectorStateStore(this.connector, this.store.rawDb, this.effectiveOwner(), connectBounds.resolvedSourceId)
    configureConnectorConsentWindow(this.connector, connectBounds, Date.parse(until))
    if (connectBounds.skipBackfill && connectBounds.baselineAtMs == null) {
      recordSourceHistoryBaseline(this.store.rawDb, this.effectiveOwner(), connectBounds.resolvedSourceId, Date.parse(until), this.grantVersion, Date.parse(until))
    }
    await this.registerPerson(this.sessionOwner)
    await this.runBackfillPass(until, connectBounds, true)
    this.initialSyncCompleted = true
    // Drain in receive order. New pushes stay buffered across awaits until the handover.
    for (const row of session.buffer ?? []) {
      if (this.stopped) return
      await this.live(row)
    }
    session.buffer = undefined
    if (this.isPollMode) {
      this.caughtUpAt = Date.parse(until)
      if (!this.stopped) this.connector.commitPoll?.()
      this.link = (await this.connector.status()).link
    }
    if (this.stopped) return
    if (this.managedPoll && this.link !== 'online') return this.disconnect()
    session.catchingUp = false
    if (this.managedPoll) {
      for (const stream of new Set(this.aliases.values())) {
        this.onRegistered?.(this.name, member.owner, stream, member.grantVersion)
      }
    }
    this.privateEvents?.ready(this.name,member.owner,member.grantVersion)
    this.repairAfter = this.clock.now().getTime() + 60_000
  }
  private async runBackfillPass(until: string, bounds: ResolvedHistoryBounds, applyBaselineMode: boolean) {
    const streams = await this.collectStreams(until, (this.archiveAll || bounds.status === 'approved') && !bounds.skipBackfill)
    const repairs: { stream: Ref, from: string, to: string, baselineOnly: boolean }[] = []
    for (const stream of streams) {
      if (this.stopped) return
      const hadPrior = Boolean(this.store.checkpoint(this.cursorSource, stream))
      const baselineOnly = applyBaselineMode && !this.initialSyncCompleted && this.initialSyncMode === 'baseline_only' && !hadPrior
      for (const gap of await this.backfill(stream, until, baselineOnly)) repairs.push({ stream, ...gap, baselineOnly })
    }
    if (bounds.status === 'approved' && !this.stopped) {
      markSourceHistoryCompleted(this.store.rawDb, this.effectiveOwner(), bounds.resolvedSourceId, Date.parse(until), this.grantVersion, Date.parse(until))
    }
    if (this.isPollMode) {
      for (const stream of streams) await this.replayLate(stream, Date.parse(until), applyBaselineMode)
    }
    for (const gap of repairs) {
      if (this.stopped) return
      await this.scan(gap.stream, gap.from, gap.to, { baselineOnly: gap.baselineOnly })
    }
  }
  /** Between forward polls, revisit the last hour and then one older hour in turn. A source need not publish
   * in timestamp order. Only an entire successful page sequence advances this separate, grant-bound cursor. */
  private async replayLate(stream: Ref, now: number, connecting: boolean) {
    if (!this.sessionOwner || !this.grantVersion || this.stopped) return
    const key = [this.effectiveOwner(), this.name, this.sessionOwner, this.grantVersion, stream] as const
    const db = this.store.rawDb
    if (connecting) {
      // Remember the first live window even if Core dies before its first poll.
      db.prepare(`INSERT OR IGNORE INTO reading_poll_replay
        (owner,source,member,version,stream,baseline_ms,due_ms,recent,older_until_ms)
        VALUES(?,?,?,?,?,?,?,1,NULL)`).run(...key, now, now + overlapMs)
      return
    }
    const saved = db.prepare(`SELECT baseline_ms,due_ms,recent,older_until_ms FROM reading_poll_replay
      WHERE owner=? AND source=? AND member=? AND version=? AND stream=?`).get(...key)
    if (saved && Number(saved.due_ms) > now) return
    const { baselineAtMs } = this.resolveHistoryBounds()
    const floor = Math.max(baselineAtMs ?? 0, Number(saved?.baseline_ms ?? this.caughtUpAt))
    const edge = now - overlapMs
    const recentStart = Math.max(floor, edge - replayWindowMs)
    const recent = saved?.recent !== 0 || recentStart === floor
    const to = recent ? edge : Math.min(recentStart, Number(saved?.older_until_ms ?? recentStart))
    const from = Math.max(floor, to - replayWindowMs)
    if (from < to && (await this.connector.probe(stream)).history === 'range') {
      // These are continuations of earlier live polls, including after a restart.
      await this.scan(stream, new Date(from).toISOString(), new Date(to).toISOString(), { continues: true })
    }
    if (this.stopped) return
    const older = recent ? saved?.older_until_ms ?? null : from === floor ? null : from
    db.prepare(`INSERT OR REPLACE INTO reading_poll_replay
      (owner,source,member,version,stream,baseline_ms,due_ms,recent,older_until_ms)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(...key, floor, now + overlapMs, Number(!recent || recentStart === floor), older)
  }
  private async pollSync() {
    if (!this.isPollMode || !this.session || this.session.catchingUp || this.stopped) return
    const until = this.clock.now().toISOString()
    const pollBounds = this.resolveHistoryBounds()
    configureConnectorConsentWindow(this.connector, pollBounds, Date.parse(until))
    await this.runBackfillPass(until, pollBounds, false)
    if (!this.stopped) this.connector.commitPoll?.()
    this.link = (await this.connector.status()).link
  }
  private async syncApprovedPushBackfill() {
    if (this.isPollMode || !this.session || this.session.catchingUp || this.stopped) return
    const bounds = this.resolveHistoryBounds()
    if (bounds.status !== 'approved') return
    const until = this.clock.now().toISOString()
    configureConnectorConsentWindow(this.connector, bounds, Date.parse(until))
    await this.runBackfillPass(until, bounds, false)
  }
  private async repairKnownGap() {
    if (this.connector.watchResume !== 'history' || !this.session || this.session.catchingUp) return
    const now = this.clock.now().getTime()
    if (now < this.repairAfter) return
    this.repairAfter = now + 60_000
    const before = new Date(now + 1).toISOString()
    const windows = [...new Set(this.aliases.values())].flatMap(stream =>
      repairableGapWindowsBefore(this.store.gaps(this.cursorSource), stream, before).map(window => ({ stream, ...window })))
    if (!windows.length) return
    const window = windows[this.repairIndex++ % windows.length]!
    if ((await this.connector.probe(window.stream)).history === 'none') return
    const pendingLocal=this.store.gaps(this.cursorSource).some(g=>g.stream===window.stream && g.reason===unverifiedLocalGap &&
      typeof g.from==='string' && g.from<=window.to && typeof g.to==='string' && g.to>=window.from)
    if (pendingLocal) {
      // A local receipt and its later authoritative event can have different timestamps.
      const floor=now-(this.connector.initialHistoryMs ?? 0)
      await this.scan(window.stream,new Date(Math.min(Date.parse(window.from),floor)).toISOString(),new Date(now).toISOString())
    } else await this.scan(window.stream,window.from,window.to)
  }
  private async check() {
    if (this.finished) return
    try {
      const { link } = await this.connector.status()
      const retry = this.error !== undefined
      this.link = link
      this.error = undefined
      if (link === 'degraded') this.onConnectionChange?.()
      if (retry || link === 'offline' || link === 'revoked') {
        if (this.session || this.lostSince) this.recordInterruption()
        await this.disconnect()
      }
      if (this.session && !await this.sameSession()) await this.disconnect()
      if (!this.session && !this.stopped && (link === 'online' || link === 'degraded')) await this.connect()
      else if (this.session && !retry) {
        if (this.isPollMode) await this.pollSync()
        else {
          await this.syncApprovedPushBackfill()
          await this.repairKnownGap()
        }
      }
      if (this.isPollMode) {
        if (this.link === 'online' && !this.error) this.consecutiveFailures = 0
        else this.consecutiveFailures++
      }
    } catch (error) {
      this.link = this.expectedGrant && authorizationFailed(error) ? 'revoked' : 'degraded'
      this.error = String(error)
      this.consecutiveFailures++
      await this.disconnect()
    }
    if (this.finished) this.cancelPoll?.()
    this.announce()
  }
  refresh() {
    this.checking ??= this.check().finally(() => { this.checking = undefined })
    return this.checking
  }
  async start() {
    const tick = async () => {
      await this.refresh()
      if (this.finished) return
      const delay = this.isPollMode ? pollBackoffMs(this.connector.pollIntervalMs, this.consecutiveFailures) : pollMs
      this.cancelPoll = this.clock.schedule(delay, tick)
    }
    await tick()
  }
  async stop() {
    this.stopped = true
    this.cancelPoll?.()
    this.session?.abort.abort()
    await this.checking
    await this.disconnect()
  }
}
