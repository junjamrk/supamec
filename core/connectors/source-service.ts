import type { SourceDeclaration } from '../contracts/plan-to-nine.ts'
import { parseRef, type Ref } from '../domain.ts'
import type { Clock, Link as ConnectionLink, UserSessionConnector } from '../ports.ts'
import type { SecretVault } from '../security/vault.ts'
import type { OutboundChannelRouter } from '../outbound/router.ts'
import { DEFAULT_HISTORY_SCAN_BUDGET } from './declarative-source.ts'
import { ConnectorSetupError, type ConnectorAccount } from './manifest.ts'
import { defineSource, transitionSource, type SourceAdapter, type SourceEvent, type SourceState, type SourceTriage } from './source-adapter.ts'
import { SourceDelivery, type Link } from './source-delivery.ts'
import { authorizationFailed, pollBackoffMs } from './source-runner.ts'
import { attachConnectorAdapterMeta } from './source-runner-helpers.ts'
import type { SourceStore } from './source-store.ts'

export interface SourceCatalog {
  adapters: readonly SourceAdapter[] | (() => readonly SourceAdapter[])
  live: boolean
  writeEnabled: boolean
  /** Host-level write capability ceiling (independent of runtime observe/live toggle). */
  writeCapable?: boolean
  configs?: Record<string, Record<string, unknown>>
}

interface Feed {
  start(): Promise<void>
  ready(): boolean
  link?(): ConnectionLink
  refresh?(): Promise<void>
  resumeProjections?(): void
  stop(): Promise<void>
}

interface SourceHost extends SourceCatalog {
  owner: string
  store: SourceStore
  clock: Clock
  vault: SecretVault
  router?: OutboundChannelRouter
  mount(name: string, connector: UserSessionConnector, accountId: Ref, version: string, onConnectionChange: () => void): Feed
  erase(name: string, member: string): void
  busy?(name: string): boolean
  /** Set while chat triage is refused for this connector. */
  triage?(connectorId: string): SourceTriage | undefined
}

type Mounted = { link: Link; delivery?: SourceDelivery; draining?: Promise<void>; feed?: Feed }
type Entry = { adapter: SourceAdapter; state: SourceState; mounted?: Mounted; pending?: Promise<void>; cancelRetry?: () => void }
type Restore = { installation: string; failures: number; version?: string }

function apply(entry: Entry, event: SourceEvent) {
  entry.state = transitionSource(entry.state, event)
}

function cancelRetry(entry?: Entry) {
  if (!entry?.cancelRetry) return
  entry.cancelRetry()
  delete entry.cancelRetry
}

function feedFailure(link?: ConnectionLink) {
  switch (link) {
    case 'revoked': return 'authorization'
    case 'offline': return 'transport'
  }
}

function offlineAtStartup(error: unknown) {
  if (error instanceof ConnectorSetupError) return [429, 502, 503].includes(error.status)
  if (!(error instanceof Error)) return false
  const cause = error.cause instanceof Error ? error.cause : error
  return error.name === 'TimeoutError' || ('code' in cause && typeof cause.code === 'string' &&
    ['ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT'].includes(cause.code))
}

function currentState({ state, mounted }: Entry): SourceState {
  if (state.phase !== 'connected' || !mounted?.feed || mounted.feed.ready()) return state
  const reason = feedFailure(mounted.feed.link?.())
  return reason ? { phase: 'failed', reason } : { phase: 'connecting' }
}

function recovering(entry: Entry) {
  const { phase } = currentState(entry)
  return !!entry.cancelRetry || phase === 'available' || phase === 'connecting'
}

function listing(entry: Entry, triage?: SourceTriage) {
  const { adapter, mounted } = entry
  const state = currentState(entry)
  const { connect, setup, declaration: _declaration, ...description } = adapter
  const writeEnabled = state.phase === 'connected' && Boolean(mounted?.delivery && mounted.link.writable)
  return { ...description, ...state, writeEnabled, ...(state.phase === 'connected' && triage && { triage }) }
}

function synthesizeDeclaration(adapter: SourceAdapter): SourceDeclaration {
  const declaration = adapter.declaration ?? describeAdapter(adapter)
  // Whatever can read history says how much of it, so the owner can be asked before any of it is read.
  return adapter.capabilities.history && !declaration.initialHistoryBudget
    ? { ...declaration, initialHistoryBudget: DEFAULT_HISTORY_SCAN_BUDGET } : declaration
}

function describeAdapter(adapter: SourceAdapter): SourceDeclaration {
  return {
    id: adapter.id,
    platform: adapter.platform,
    name: adapter.name,
    version: '1.0.0',
    origin: 'builtin',
    transport: 'builtin_connector',
    configFields: [],
    itemSchema: {
      idField: 'id',
      statusField: 'status',
      refField: 'ref',
      titleField: 'title',
      bodyField: 'body',
      occurredAtField: 'occurredAt',
    },
    risk: {
      level: adapter.risk.level,
      readOnly: !adapter.capabilities.send,
      allowedDomains: [],
      identityMode: adapter.identity === 'owner' ? 'owner' : 'bot',
      note: adapter.risk.note,
    },
    trusted: adapter.trusted ?? (adapter.identity === 'owner'),
    localOnly: adapter.localOnly ?? false,
    sessionProjection: {
      unit: adapter.platform === 'github' ? 'per-connection' : 'per-stream',
      surface: adapter.platform === 'github' ? 'builtin:review' : 'builtin:conversation',
      supportsOutboundReply: adapter.capabilities.send,
      supportedActions: adapter.capabilities.send ? ['send', 'reply'] : [],
    },
  }
}

export class SourceService {
  private catalog?: Map<string, Entry>
  private readonly host: SourceHost
  private readonly abort = new AbortController()
  private writeEnabled: boolean

  constructor(host: SourceHost) {
    this.host = host
    this.writeEnabled = Boolean(host.writeEnabled) && host.writeCapable !== false
  }

  isWriteEnabled(): boolean {
    return this.writeEnabled
  }

  /**
   * Dynamically toggle runtime live write delivery across connected owner sources (E1)
   * without tearing down sockets or mutating `grantVersion` when `writeCapable: true`.
   * Respects immutable `host.writeCapable === false` ceiling and retires/drains all active
   * `SourceDelivery` writers cleanly when leaving live mode (`!next`).
   */
  async setWriteEnabled(enabled: boolean): Promise<void> {
    const next = Boolean(enabled) && this.host.writeCapable !== false
    if (this.writeEnabled === next) return
    this.writeEnabled = next
    if (!this.catalog || this.abort.signal.aborted) return

    this.syncDeliveries()
    if (!next) {
      const draining: Promise<void>[] = []
      for (const entry of this.catalog.values()) {
        if (entry.mounted?.draining) draining.push(entry.mounted.draining)
      }
      await Promise.allSettled(draining)
    }
  }

  /** Trigger bounded backfill immediately on an already-connected source after history consent approval (#137). */
  async triggerHistoryBackfill(sourceId: string): Promise<boolean> {
    if (!this.catalog || this.abort.signal.aborted) return false
    const entry = this.catalog.get(sourceId)
    if (!entry?.mounted?.feed || currentState(entry).phase !== 'connected') return false
    if (typeof entry.mounted.feed.refresh === 'function') {
      await entry.mounted.feed.refresh()
      return true
    }
    return false
  }

  private get entries() {
    if (this.catalog) return this.catalog
    const entries = new Map<string, Entry>()
    const connectors = new Set<string>()
    const { adapters } = this.host
    for (const input of typeof adapters === 'function' ? adapters() : adapters) {
      const adapter = defineSource(input)
      if (entries.has(adapter.id) || connectors.has(adapter.connectorId)) throw new Error('Duplicate source')
      entries.set(adapter.id, { adapter, state: { phase: 'available' } })
      connectors.add(adapter.connectorId)
    }
    this.catalog = entries
    return entries
  }

  installed() {
    return this.catalog || this.host.store.hasInstallations() ? this.list() : []
  }

  managesInbound(source: string, member: Ref, connector: UserSessionConnector) {
    if (!this.catalog) return false
    for (const { adapter, mounted } of this.catalog.values()) {
      if (adapter.connectorId === source && mounted?.link.connector === connector && mounted.link.member === member) return true
    }
    return false
  }

  /** Local grant check for an owner viewing a previously read message. */
  hasReadingGrant(source: string, member: Ref, version: string): boolean {
    if (!this.catalog || this.abort.signal.aborted) return false
    for (const entry of this.catalog.values()) {
      const link = entry.mounted?.link
      if (entry.adapter.connectorId !== source || !link || link.member !== member ||
          link.version !== version || currentState(entry).phase !== 'connected') continue
      const active = this.host.store.get(entry.adapter.id)
      return !!active && !active.retiring && active.installation === link.installation && active.member === member
    }
    return false
  }

  isRecovering(channel: string) {
    if (this.abort.signal.aborted || !channel.startsWith('source.')) return false
    const id = channel.slice('source.'.length)
    const installation = this.host.store.get(id)
    if (!installation || installation.retiring) return false
    const entry = this.entries.get(id)
    if (!entry) return false
    if (recovering(entry)) return true
    const readers = entry.adapter.deliversFor
    if (!readers || !entry.mounted || entry.mounted.delivery) return false
    return [...this.entries.values()].some(reader => {
      if (!readers.includes(reader.adapter.connectorId) || !recovering(reader)) return false
      const saved = this.host.store.get(reader.adapter.id)
      return saved?.member === installation.member && !saved.retiring
    })
  }

  list() {
    return [...this.entries.values()].map(entry => this.listing(entry))
  }

  listDeclarations(): readonly SourceDeclaration[] {
    return [...this.entries.values()].map(entry => synthesizeDeclaration(entry.adapter))
  }

  getDeclaration(id: string): SourceDeclaration | null {
    const entry = this.entries.get(id)
    return entry ? synthesizeDeclaration(entry.adapter) : null
  }

  private listing(entry: Entry) {
    return listing(entry, this.host.triage?.(entry.adapter.connectorId))
  }

  private async serial<T>(id: string, perform: (entry: Entry) => Promise<T>): Promise<T> {
    const entry = this.entries.get(id)
    if (!entry) throw new ConnectorSetupError(404, 'Unknown source')
    const operation = (entry.pending ?? Promise.resolve()).then(() => {
      if (this.abort.signal.aborted) throw new ConnectorSetupError(503, 'Source service is stopping')
      return perform(entry)
    })
    const pending = operation.then(() => {}, () => {})
    entry.pending = pending
    try { return await operation } finally {
      if (entry.pending === pending) delete entry.pending
    }
  }

  private retry(entry: Entry, account: ConnectorAccount, restore: Restore, interval?: number) {
    const { adapter } = entry
    const { store, clock, vault } = this.host
    const failures = restore.failures + 1
    const cancel = clock.schedule(pollBackoffMs(interval, failures), async () => {
      await this.serial(adapter.id, async current => {
        if (current.cancelRetry !== cancel) return
        delete current.cancelRetry
        const saved = store.get(adapter.id)
        if (!saved || saved.retiring || saved.installation !== restore.installation) return
        if (adapter.setup.account(vault)?.id !== account.id) return apply(current, { type: 'error', reason: 'authorization' })
        await this.open(current, account, { ...restore, failures })
      }).catch(() => {})
    })
    entry.cancelRetry = cancel
  }

  private syncDeliveries = () => {
    if (this.abort.signal.aborted) return
    const ready = new Map<string, Mounted>()
    for (const entry of this.entries.values()) {
      if (entry.mounted && currentState(entry).phase === 'connected') ready.set(entry.adapter.connectorId, entry.mounted)
    }
    for (const { adapter, mounted } of this.entries.values()) {
      if (!mounted) continue
      // Recompute live writability for ALL mounted sources (including temporarily recovering ones) without tearing down read-only feeds (#145.2).
      const wantWritable = Boolean(
        this.host.router && this.writeEnabled && this.host.writeCapable !== false
        && mounted.link.connector.ownerDeliveryEnabled && adapter.identity === 'owner' && adapter.capabilities.send,
      )
      if (mounted.link.writable !== wantWritable) {
        mounted.link = { ...mounted.link, writable: wantWritable }
        if (wantWritable) this.host.store.register(adapter.id, adapter.name)
      }
      const { link } = mounted
      const readersReady = (adapter.deliversFor ?? []).every(name => ready.get(name)?.link.member === link.member)
      if (link.writable && ready.has(adapter.connectorId) && readersReady) {
        mounted.delivery ??= new SourceDelivery(link, this.host.clock, this.host.router)
      } else if (mounted.delivery) {
        mounted.draining = Promise.all([mounted.draining, mounted.delivery.retire()]).then(() => {})
        delete mounted.delivery
      }
    }
  }

  private async open(entry: Entry, account: ConnectorAccount, restore?: Restore) {
    const { adapter } = entry
    const { owner, clock, vault, live, configs, store, router } = this.host
    // Keep connector grantVersion & ownerDeliveryEnabled stable across observe <-> live toggles when host is writeCapable (#134/#135).
    const connectWritable = Boolean(this.host.writeCapable ?? this.writeEnabled)
    const hadPriorInstall = Boolean(store.get(adapter.id))
    let installedHere = false
    apply(entry, { type: 'start' })
    const config = configs?.[adapter.id] ?? configs?.[adapter.connectorId] ?? configs?.[adapter.platform]
    let client: UserSessionConnector | undefined
    let feed: Feed | undefined
    try {
      const connector = client = await adapter.connect({ owner, clock, vault, live, writeEnabled: connectWritable, config })
      const effectiveLocalOnly = Boolean((connector as { localOnly?: boolean }).localOnly ?? adapter.localOnly)
      const effectiveDeclaration = synthesizeDeclaration(adapter)
      attachConnectorAdapterMeta(connector, {
        sourceId: adapter.id,
        connectorId: adapter.connectorId,
        declaration: effectiveDeclaration,
        trusted: adapter.trusted,
        localOnly: effectiveLocalOnly,
      })
      const { owner: member, grantVersion: version } = await connector.me()
      const identity = parseRef(member)
      if (identity.kind !== 'participant' || identity.platform !== adapter.platform ||
          !version || (restore?.version && restore.version !== version)) {
        throw new ConnectorSetupError(409, 'Source identity changed')
      }
      const verifyAccount = () => {
        const saved = adapter.setup.account(vault)
        if (restore && !saved) throw new ConnectorSetupError(401, 'Source authorization changed')
        if (saved?.id !== account.id) throw new ConnectorSetupError(409, 'Source identity changed')
        const prior = store.get(adapter.id)
        if ((prior && (prior.retiring || prior.member !== member)) || (restore && prior?.installation !== restore.installation)) {
          throw new ConnectorSetupError(409, 'Disconnect the previous account first')
        }
      }
      verifyAccount()
      if (restore) restore.version ??= version
      // Seed pending declaration with enabled=false BEFORE feed.start() so B6 consent blocks unapproved initial backfill without creating phantom enabled sidebar rows (#145.1).
      store.ensureBuiltinDeclaration?.(effectiveDeclaration, {
        trusted: adapter.trusted,
        localOnly: effectiveLocalOnly,
        choseLocalOnly: !restore && effectiveLocalOnly,
        enabled: false,
        nowMs: clock.now().getTime(),
      })
      if (adapter.capabilities.history || adapter.capabilities.realtime) {
        feed = this.host.mount(adapter.connectorId, connector, member, version, this.syncDeliveries)
        await feed.start()
        verifyAccount()
        if (!feed.ready()) throw new ConnectorSetupError(502, 'Source history is unavailable')
      }
      this.abort.signal.throwIfAborted()
      const installation = store.install(adapter.id, member, clock.now().getTime())
      installedHere = !hadPriorInstall
      // Re-read LIVE this.writeEnabled after async open/feed.start so concurrent toggles are reconciled accurately (#135.1).
      const writable = Boolean(
        router && this.writeEnabled && this.host.writeCapable !== false
        && connector.ownerDeliveryEnabled && adapter.identity === 'owner' && adapter.capabilities.send,
      )
      if (writable) store.register(adapter.id, adapter.name)
      entry.mounted = { link: { adapter, connector, member, version, installation, writable }, feed }
      apply(entry, { type: 'ready', account })
      this.syncDeliveries()
      // Enable built-in declaration ONLY after open()/feed.start()/store.install()/syncDeliveries() all succeed (#145.1).
      store.ensureBuiltinDeclaration?.(effectiveDeclaration, {
        trusted: adapter.trusted,
        localOnly: effectiveLocalOnly,
        enabled: true,
        nowMs: clock.now().getTime(),
      })
      feed?.resumeProjections?.()
    } catch (error) {
      const link = feed?.link?.()
      const reason = authorizationFailed(error) ? 'authorization'
        : error instanceof ConnectorSetupError && error.status === 409 ? 'account'
        : feed ? feedFailure(link) ?? 'archive' : 'transport'
      apply(entry, { type: 'error', reason })
      if (installedHere && !hadPriorInstall) {
        store.retire(adapter.id)
        store.remove(adapter.id)
      }
      if (!restore && !store.get(adapter.id)) store.disableBuiltinDeclaration?.(adapter.id)
      if (entry.mounted) await this.stop(entry)
      else await feed?.stop()
      await client?.close?.().catch(() => {})
      const retryable = feed ? link === 'offline' || link === 'degraded' : offlineAtStartup(error)
      if (restore && retryable && reason !== 'authorization' && reason !== 'account' && !this.abort.signal.aborted) {
        return this.retry(entry, account, restore, client?.pollIntervalMs)
      }
      if (error instanceof ConnectorSetupError) throw error
      throw new ConnectorSetupError(502, 'Could not connect to the source')
    }
  }

  install(id: string, input: unknown) {
    cancelRetry(this.catalog?.get(id))
    return this.serial(id, async entry => {
      const { adapter } = entry
      const state = currentState(entry)
      if (state.phase === 'connected') return { source: this.listing(entry), result: { state: 'connected' as const, account: state.account } }
      if (state.phase === 'connecting') throw new ConnectorSetupError(409, 'Source is reconnecting')
      if (adapter.missingDependency) throw new ConnectorSetupError(503, 'Required source runtime is unavailable')
      if (this.host.store.get(id)?.retiring) throw new ConnectorSetupError(409, 'Finish disconnecting this source first')
      if (state.phase === 'failed') {
        apply(entry, { type: 'error', reason: state.reason })
        const connector = entry.mounted?.link.connector
        await this.stop(entry)
        await connector?.close?.()
      }
      if (this.host.busy?.(adapter.connectorId)) throw new ConnectorSetupError(409, 'This source is configured by the host')
      apply(entry, { type: 'configure' })
      try {
        const result = await adapter.setup.submit(input, { vault: this.host.vault, signal: this.abort.signal })
        if (result.state === 'connected') await this.open(entry, result.account)
        return { source: this.listing(entry), result }
      } catch (error) {
        if (entry.state.phase === 'setup') apply(entry, { type: 'error', reason: 'authorization' })
        if (error instanceof ConnectorSetupError) throw error
        throw new ConnectorSetupError(502, 'Source authorization failed')
      }
    })
  }

  private async stop(entry: Entry) {
    cancelRetry(entry)
    const mounted = entry.mounted
    if (!mounted) return
    await Promise.all([mounted.delivery?.retire(), mounted.draining])
    await mounted.feed?.stop()
    delete entry.mounted
  }

  disconnect(id: string) {
    cancelRetry(this.catalog?.get(id))
    return this.serial(id, async entry => {
      const { adapter, mounted } = entry
      const { store, vault } = this.host
      apply(entry, { type: 'stop' })
      try {
        this.syncDeliveries()
        const prior = store.get(id)
        store.retire(id)
        await this.stop(entry)
        await mounted?.link.connector.revoke()
        await adapter.setup.disconnect({ vault })
        if (prior) this.host.erase(adapter.connectorId, prior.member)
        store.remove(id)
        apply(entry, { type: 'retired' })
        return { source: this.listing(entry) }
      } catch {
        apply(entry, { type: 'error', reason: 'retirement' })
        throw new ConnectorSetupError(503, 'Source cleanup is incomplete. Retry disconnecting.')
      }
    })
  }

  async restore() {
    if (!this.host.store.hasInstallations()) return
    await Promise.all([...this.entries.keys()].map(async id => {
      const prior = this.host.store.get(id)
      if (!prior) return
      try {
        if (prior.retiring) await this.disconnect(id)
        else await this.serial(id, async entry => {
          if (entry.state.phase !== 'available') return
          if (entry.adapter.missingDependency) return apply(entry, { type: 'error', reason: 'transport' })
          const account = entry.adapter.setup.account(this.host.vault)
          if (!account) return apply(entry, { type: 'error', reason: 'authorization' })
          await this.open(entry, account, { installation: prior.installation, failures: 0 })
        })
      } catch {
        const entry = this.entries.get(id)!
        if (entry.state.phase !== 'failed') apply(entry, { type: 'error', reason: 'transport' })
      }
    }))
  }

  private sender(readers: readonly string[], member: string) {
    const matches = [...this.entries.values()].flatMap(entry => {
      const { adapter, mounted } = entry
      if (!mounted?.delivery || !mounted.link.writable || mounted.link.member !== member || currentState(entry).phase !== 'connected') return []
      if (!readers.some(name => name === adapter.connectorId || adapter.deliversFor?.includes(name))) return []
      return [{ rank: ['low', 'medium', 'high'].indexOf(adapter.risk.level), delivery: mounted.delivery }]
    }).sort((a, b) => a.rank - b.rank)
    if (matches.length && matches[0]?.rank !== matches[1]?.rank) return matches[0]!.delivery
  }

  canDeliver(readers: readonly string[], member: string) {
    return this.sender(readers, member) !== undefined
  }

  matchesDelivery(readers: readonly string[], member: string, target: Ref, channel: string, grant: string) {
    return this.sender(readers, member)?.matches(target, channel, grant) === true
  }

  async route(readers: readonly string[], member: string, target: Ref) {
    const sender = this.sender(readers, member)
    if (!sender) throw new ConnectorSetupError(403, 'No unique sender is authorized for this conversation')
    const route = await sender.route(target)
    if (sender !== this.sender(readers, member)) throw new ConnectorSetupError(403, 'Source disconnected')
    return route
  }

  async close() {
    this.abort.abort()
    if (!this.catalog) return
    await Promise.all([...this.entries.values()].map(async entry => {
      await entry.pending
      const connector = entry.mounted?.link.connector
      await this.stop(entry)
      await connector?.close?.()
    }))
  }
}
