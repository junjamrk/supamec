import type { DatabaseSync } from 'node:sqlite'
import type { HookBus } from './hooks/bus.ts'
import { withdrawal } from './storage/message-context.ts'
import type { Clock, Gap, Link, UserSessionConnector } from './ports.ts'
import { WatchCursorExpired, unverifiedLocalGap } from './ports.ts'
import { connectorStatus } from './api-schemas.ts'
import type { ApiEvent } from './api-schemas.ts'
import { changeSchema, parseRef } from './domain.ts'
import type { Change, Ref } from './domain.ts'
import type { Store } from './storage/store.ts'
import { reconcileBeforeIngest, type StreamAliasMap } from './connectors/feishu-cli/dedupe.ts'

const overlapMs = 60_000
const pollMs = 5_000
const defaultPollModeIntervalMs = 60_000
interface Session {
  abort: AbortController
  reader?: AsyncIterator<Change>
  catchingUp: boolean
  buffer?: Change[]
  done?: Promise<void>
}
export type OnArchivedChange = (source: string, sessionOwner: Ref, row: Change, receivedAt: number, grantVersion:string) => void

export class SourceRunner {
  readonly name: string
  private connector: UserSessionConnector
  private clock: Clock
  private store: Store
  private publish: (event: ApiEvent) => void
  private aliases = new Map<Ref, Ref>()
  private people = new Set<Ref>()
  private session?: Session
  private cancelPoll?: () => void
  private checking?: Promise<void>
  private stopped = false
  private expiredCursor = false
  private link: Link = 'offline'
  private error?: string
  private repairAfter = 0
  private repairIndex = 0
  private consecutiveFailures = 0
  private lostSince?: string
  private lastStatus?: string
  private sessionOwner?: Ref
  private grantVersion?: string
  private cursorSource: string
  private onRegistered?:(source:string,member:Ref,stream:Ref,version:string)=>void
  private privateEvents?:{withdrawn:(source:string,member:Ref,stream:Ref,version:string,target:Ref,event:Ref)=>void,ready:(source:string,member:Ref,version:string)=>void}
  available(stream:Ref,member:Ref,version:string,from:string) {
    return this.sessionOwner===member && this.grantVersion===version && !!this.session && !this.session.catchingUp &&
      !this.error && this.link==='online' && !this.store.gaps(this.cursorSource).some(g=>(!g.stream || g.stream===stream) && g.to>=from)
  }
  private onArchived?: OnArchivedChange
  private hookBus?: HookBus

  constructor(name: string, connector: UserSessionConnector, clock: Clock, store: Store,
    publish: (event: ApiEvent) => void, onArchived?: OnArchivedChange, onRegistered?:SourceRunner['onRegistered'],
    privateEvents?:SourceRunner['privateEvents'], hookBus?: HookBus) {
    this.name = name
    this.cursorSource = name
    this.connector = connector
    this.clock = clock
    this.store = store
    this.publish = publish
    this.onArchived = onArchived
    this.onRegistered = onRegistered
    this.privateEvents=privateEvents
    this.hookBus = hookBus
  }
  setHookBus(hookBus?: HookBus) {
    this.hookBus = hookBus
  }
  private persistCursorV2(streamKey: Ref, cursor: { watermark: string, cursor?: string }, updatedAtMs: number) {
    const db = (this.store as unknown as { db?: DatabaseSync }).db
    if (!db) return
    const hasTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_cursors_v2'").get())
    if (!hasTable) return
    db.prepare(`
      INSERT OR REPLACE INTO sync_cursors_v2(connector_id, stream_key, cursor_json, updated_at)
      VALUES (?, ?, ?, ?)
    `).run(this.cursorSource, streamKey, JSON.stringify(cursor), updatedAtMs)
  }
  private emitIngestedHook(change: Change, receivedAtMs: number) {
    if (!this.hookBus) return
    void this.hookBus
      .emit('onEventIngested', {
        source: this.name,
        stream: change.stream,
        change,
        receivedAt: receivedAtMs,
      })
      .catch(() => {})
  }
  private ingest(row: Change, canonical: Ref, live: boolean, at: string) {
    const owner=this.sessionOwner
    const inserted=this.store.ingest(this.name,row,canonical,live,at,owner,this.cursorSource,()=>{
      if (owner && this.grantVersion) this.onArchived?.(this.name,owner,{...row,stream:canonical},Date.parse(at),this.grantVersion)
    }, this.connector.watchResume !== 'history')
    const target=withdrawal(row)
    if (inserted && owner && this.grantVersion && target) this.privateEvents?.withdrawn(this.name,owner,canonical,this.grantVersion,target,row.id)
    return inserted
  }
  get isPrivate() { return this.connector.archiveAccess === 'private' }
  private get isPollMode() { return this.connector.deliveryMode === 'poll' }
  private basePollMs(): number {
    if (!this.isPollMode) return pollMs
    const configured = this.connector.pollIntervalMs
    return configured !== undefined && Number.isFinite(configured) && configured > 0
      ? Math.floor(configured)
      : defaultPollModeIntervalMs
  }
  private nextTickDelayMs(): number {
    const base = this.basePollMs()
    if (!this.isPollMode || this.consecutiveFailures <= 0) return base
    const exp = Math.min(this.consecutiveFailures, 5)
    const maxBackoff = Math.max(base * 8, 5 * 60_000)
    return Math.min(base * Math.pow(2, exp), maxBackoff)
  }
  feedStatus() {
    const gaps=this.store.gaps(this.cursorSource)
    return {name:this.name, link:this.link, ready:!!this.session && !this.session.catchingUp && !this.error && this.link==='online',
      openGaps:gaps.length,localVerification:gaps.some(g=>g.reason===unverifiedLocalGap)}
  }
  status() {
    return connectorStatus.parse({ name: this.name, link: this.link, gaps: this.store.gaps(this.cursorSource), error: this.error })
  }
  private async sameSession() {
    const member=await this.connector.me()
    return member.owner===this.sessionOwner && member.grantVersion===this.grantVersion
  }
  private async verifySession() {
    if (!await this.sameSession()) throw new WatchCursorExpired('Connector session changed during receipt')
  }
  private announce() {
    if (this.stopped) return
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
    const known = await this.connector.conversation?.(canonical) ??
      { ref: canonical, title: canonical, kind: 'group' as const }
    for (const ref of known.members ?? []) await this.registerPerson(ref)
    await this.verifySession()
    this.store.directory(alias, known, this.clock.now().toISOString())
    this.store.archive.label({connector:this.name,sessionOwner:this.sessionOwner!},known.ref,known.title)
    if(this.sessionOwner && this.grantVersion)this.onRegistered?.(this.name,this.sessionOwner,canonical,this.grantVersion)
    this.aliases.set(alias, canonical)
    return canonical
  }
  private duplicateOfficialIdsForBatch(rows: readonly Change[], mapped: readonly Ref[]): Set<Ref> {
    const duplicates = new Set<Ref>()
    const groups = new Map<string, { officialStream: Ref, canonicalStream: Ref, items: Change[], maxMs: number }>()
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!
      const canonicalStream = mapped[i]!
      let officialStream: Ref | null = null
      let itemForReconcile = row
      if (row.stream !== canonicalStream) {
        officialStream = row.stream
      } else {
        try {
          const msgParts = parseRef(row.id)
          const streamParts = parseRef(canonicalStream)
          if (msgParts.nativeId.startsWith('om_') && /^[1-9]\d*$/u.test(streamParts.nativeId)) {
            officialStream = `ref:${streamParts.platform}/${streamParts.tenant}/conversation/oc_resolved` as Ref
            itemForReconcile = { ...row, stream: officialStream }
          }
        } catch {
          officialStream = null
        }
      }
      if (!officialStream) continue
      const key = `${officialStream}\0${canonicalStream}`
      const ms = Date.parse(row.occurredAt)
      const group = groups.get(key)
      if (group) {
        group.items.push(itemForReconcile)
        if (Number.isFinite(ms) && ms > group.maxMs) group.maxMs = ms
      } else {
        groups.set(key, {
          officialStream,
          canonicalStream,
          items: [itemForReconcile],
          maxMs: Number.isFinite(ms) ? ms : this.clock.now().getTime(),
        })
      }
    }
    for (const group of groups.values()) {
      const existingNative = this.store.messages(
        group.canonicalStream,
        Math.max(50, group.items.length * 4),
        { time: new Date(group.maxMs + 2_000).toISOString(), id: '\uffff' },
      ).items.filter(m => !parseRef(m.id).nativeId.startsWith('om_'))
      if (!existingNative.length) continue
      const result = reconcileBeforeIngest(
        existingNative,
        group.items,
        new Map([[group.officialStream, group.canonicalStream]]),
      )
      for (const match of result.skippedDuplicates) {
        duplicates.add(match.officialId)
      }
    }
    return duplicates
  }
  private async live(row: Change) {
    const stream = await this.register(row.stream)
    await this.registerPerson(row.author)
    await this.verifySession()
    if (!this.session || this.session.abort.signal.aborted || this.stopped) return
    const duplicates = this.duplicateOfficialIdsForBatch([row], [stream])
    if (duplicates.has(row.id)) return
    const at = this.clock.now().toISOString()
    const canonicalChange = { ...row, stream }
    if (this.store.transaction(() => this.ingest(row, stream, true, at))) {
      this.publish({ type: 'change.ingested', data: canonicalChange })
      this.emitIngestedHook(canonicalChange, Date.parse(at))
    }
  }
  private async consume(session: Session) {
    if (!session.reader) return
    try {
      while (!session.abort.signal.aborted) {
        const item = await session.reader.next()
        if (item.done || session.abort.signal.aborted) break
        const row = changeSchema.parse(item.value)
        if (session.buffer) session.buffer.push(row)
        else await this.live(row)
      }
      if (!session.abort.signal.aborted) this.error = 'Watch ended'
    } catch (error) {
      if (!session.abort.signal.aborted) {
        this.error = String(error)
        this.expiredCursor = error instanceof WatchCursorExpired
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
    session.abort.abort()
    try { await session.reader?.return?.() } finally { await session.done }
  }
  private async backfill(canonical: Ref, until: string) {
    const saved = this.store.checkpoint(this.cursorSource, canonical)
    const first = this.connector.initialHistoryMs === undefined ? 0 : Date.parse(until) - this.connector.initialHistoryMs
    const from = new Date(Math.max(0, saved ? Date.parse(saved.source_updated_at) - overlapMs : first)).toISOString()
    const { history } = await this.connector.probe(canonical)
    if (history === 'none') {
      await this.verifySession()
      this.store.transaction(() => this.store.finishPage(this.cursorSource, canonical,
        [{ from, to: until, reason: 'history unavailable' }], until, undefined, until, from))
      return []
    }
    await this.scan(canonical, from, until, { watermark: saved?.source_updated_at ?? from, cursor: saved?.cursor ?? undefined })
    return this.store.gapWindowsBefore(this.cursorSource, canonical, from)
  }
  private async scan(canonical: Ref, from: string, until: string, forward?: { watermark: string, cursor?: string }) {
    const reported = new Map<string, Gap>()
    let page: string | undefined, cursor = forward?.cursor
    do {
      const result = await this.connector.backfill(canonical, from, until, page)
      for (const gap of result.gaps) reported.set(JSON.stringify([gap.from, gap.to, gap.reason]), gap)
      const rows = result.items.map(row => changeSchema.parse(row))
      const mapped: Ref[] = []
      for (const row of rows) {
        mapped.push(await this.register(row.stream))
        await this.registerPerson(row.author)
      }
      await this.verifySession()
      const duplicateOfficialIds = this.duplicateOfficialIdsForBatch(rows, mapped)
      const at = this.clock.now().toISOString()
      const added = this.store.transaction(() => {
        const events: Change[] = []
        rows.forEach((row, i) => {
          const stream = mapped[i]!
          if (!duplicateOfficialIds.has(row.id) && this.ingest(row, stream, false, at)) {
            events.push({ ...row, stream })
          }
          cursor = row.cursor ?? cursor
        })
        const gaps = result.next ? result.gaps : [...reported.values()]
        const completedFrom = result.next ? undefined : from
        if (forward) {
          // Until the last page succeeds only the previous window is known complete.
          const nextWatermark = result.next ? forward.watermark : until
          this.store.finishPage(this.cursorSource, canonical, gaps, nextWatermark, cursor, at, completedFrom)
          this.persistCursorV2(canonical, { watermark: nextWatermark, ...(cursor !== undefined ? { cursor } : {}) }, Date.parse(at))
        } else {
          // A historical row's opaque cursor cannot supersede the forward checkpoint.
          this.store.recordPageGaps(this.cursorSource, canonical, gaps, until, at, completedFrom)
        }
        return events
      })
      const receivedAtMs = Date.parse(at)
      for (const data of added) {
        this.publish({ type: 'change.ingested', data })
        this.emitIngestedHook(data, receivedAtMs)
      }
      page = result.next
    } while (page && !this.stopped)
  }
  private async collectStreams(until: string): Promise<Set<Ref>> {
    const streams = new Set<Ref>()
    let page: string | undefined
    do {
      const result = await this.connector.streams(page)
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
    const member=await this.connector.me()
    this.sessionOwner=member.owner
    this.grantVersion=member.grantVersion
    this.cursorSource=this.store.accountCheckpoint(this.name,member.owner)
    const until = this.clock.now().toISOString()
    const abort = new AbortController()
    let session: Session
    if (this.isPollMode) {
      session = { abort, catchingUp: true }
      this.session = session
    } else {
      const cursor = this.expiredCursor ? undefined : this.store.checkpoint(this.cursorSource)?.cursor ?? undefined
      this.expiredCursor = false
      let reader: AsyncIterator<Change>
      try { reader = this.connector.watch(cursor, abort.signal)[Symbol.asyncIterator]() }
      catch (error) {
        if (!cursor || !(error instanceof WatchCursorExpired)) throw error
        reader = this.connector.watch(undefined, abort.signal)[Symbol.asyncIterator]()
      }
      // A source without a resume token may commit verified pushes while backfill is running.
      // Only completed history pages advance that stream's coverage checkpoint.
      session = { abort, catchingUp:true, buffer:this.connector.watchResume==='history' ? undefined : [], reader }
      this.session = session
      session.done = this.consume(session)
    }
    this.aliases.clear()
    this.people.clear()
    await this.registerPerson(this.sessionOwner)
    const streams = await this.collectStreams(until)
    const repairs: { stream: Ref, from: string, to: string }[] = []
    for (const stream of streams) {
      if (this.stopped) return
      const olderGaps = await this.backfill(stream, until)
      for (const gap of olderGaps) repairs.push({ stream, ...gap })
    }
    // Refresh every forward checkpoint before retrying older holes on their respective streams.
    for (const gap of repairs) {
      if (this.stopped) return
      await this.scan(gap.stream, gap.from, gap.to)
    }
    // Drain in receive order. New pushes stay buffered across awaits until the handover.
    for (const row of session.buffer ?? []) {
      if (this.stopped) return
      await this.live(row)
    }
    session.buffer = undefined
    session.catchingUp = false
    this.privateEvents?.ready(this.name,member.owner,member.grantVersion)
    this.repairAfter = this.clock.now().getTime() + 60_000
    if (this.isPollMode) {
      this.link = (await this.connector.status()).link
    }
  }
  private async pollSync() {
    if (!this.isPollMode || !this.session || this.session.catchingUp || this.stopped) return
    const until = this.clock.now().toISOString()
    const streams = await this.collectStreams(until)
    const repairs: { stream: Ref, from: string, to: string }[] = []
    for (const stream of streams) {
      if (this.stopped) return
      const olderGaps = await this.backfill(stream, until)
      for (const gap of olderGaps) repairs.push({ stream, ...gap })
    }
    for (const gap of repairs) {
      if (this.stopped) return
      await this.scan(gap.stream, gap.from, gap.to)
    }
    this.link = (await this.connector.status()).link
  }
  private async repairKnownGap() {
    if (this.connector.watchResume !== 'history' || !this.session || this.session.catchingUp) return
    const now = this.clock.now().getTime()
    if (now < this.repairAfter) return
    this.repairAfter = now + 60_000
    const before = new Date(now + 1).toISOString()
    const windows = [...new Set(this.aliases.values())].flatMap(stream =>
      this.store.gapWindowsBefore(this.cursorSource,stream,before).map(window => ({stream,...window})))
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
    if (this.stopped) return
    try {
      const { link } = await this.connector.status()
      const retry = this.error !== undefined
      this.link = link
      this.error = undefined
      if (retry || link === 'offline' || link === 'revoked') {
        if (this.session || this.lostSince) this.recordInterruption()
        await this.disconnect()
      }
      if (this.session && !await this.sameSession()) await this.disconnect()
      if (!this.session && !this.stopped && (link === 'online' || link === 'degraded')) await this.connect()
      else if (this.session && !retry) {
        if (this.isPollMode) await this.pollSync()
        else await this.repairKnownGap()
      }
      if (this.isPollMode) {
        if (this.link === 'online' && !this.error) this.consecutiveFailures = 0
        else this.consecutiveFailures++
      }
    } catch (error) {
      this.link = 'degraded'
      this.error = String(error)
      this.consecutiveFailures++
      await this.disconnect()
    }
    this.announce()
  }
  refresh() {
    this.checking ??= this.check().finally(() => { this.checking = undefined })
    return this.checking
  }
  async start() {
    const tick = async () => {
      await this.refresh()
      if (!this.stopped) this.cancelPoll = this.clock.schedule(this.nextTickDelayMs(), tick)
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

export const DEFAULT_INBOUND_DEBOUNCE_MS = 2_500
export const DEFAULT_BIDIRECTIONAL_DEDUPE_TOLERANCE_MS = 2_000

export interface VerificationRetryItem {
  id: string
  connectorId: string
  stream: Ref
  change: Change
  attempts: number
  lastError?: string
  enqueuedAt: number
}

export interface SensorBusOptions {
  inboundDebounceMs?: number
  bidirectionalDedupeToleranceMs?: number
  hookBus?: HookBus
  clock?: Pick<Clock, 'now' | 'schedule'>
  onFlush?: (stream: Ref, batch: readonly Change[], source: string) => void | Promise<void>
}

interface PendingInboundStream {
  source: string
  changes: Map<Ref, Change>
  cancelTimer?: () => void
  onFlush?: (stream: Ref, batch: readonly Change[], source: string) => void | Promise<void>
}

export class SensorBus {
  readonly inboundDebounceMs: number
  readonly bidirectionalDedupeToleranceMs: number
  private readonly hookBus?: HookBus
  private readonly nowMs: () => number
  private readonly scheduleTimer: (delayMs: number, run: () => void) => () => void
  private readonly onFlush?: (stream: Ref, batch: readonly Change[], source: string) => void | Promise<void>
  private readonly pendingByStream = new Map<Ref, PendingInboundStream>()
  private readonly retryQueue = new Map<string, VerificationRetryItem>()

  constructor(opts: SensorBusOptions = {}) {
    this.inboundDebounceMs = Math.max(0, Math.floor(opts.inboundDebounceMs ?? DEFAULT_INBOUND_DEBOUNCE_MS))
    this.bidirectionalDedupeToleranceMs = Math.max(
      0,
      Math.floor(opts.bidirectionalDedupeToleranceMs ?? DEFAULT_BIDIRECTIONAL_DEDUPE_TOLERANCE_MS),
    )
    this.hookBus = opts.hookBus
    this.onFlush = opts.onFlush
    this.nowMs = opts.clock ? () => opts.clock!.now().getTime() : () => Date.now()
    this.scheduleTimer = opts.clock
      ? (delayMs, run) => opts.clock!.schedule(delayMs, run)
      : (delayMs, run) => {
          const handle = setTimeout(run, delayMs)
          return () => clearTimeout(handle)
        }
  }

  enqueueInbound(
    stream: Ref,
    change: Change,
    source: string,
    onFlush?: (stream: Ref, batch: readonly Change[], source: string) => void | Promise<void>,
  ): void {
    let entry = this.pendingByStream.get(stream)
    if (!entry) {
      entry = { source, changes: new Map(), onFlush: onFlush ?? this.onFlush }
      this.pendingByStream.set(stream, entry)
    } else {
      entry.source = source
      if (onFlush) entry.onFlush = onFlush
    }
    entry.changes.set(change.id, change)
    entry.cancelTimer?.()
    if (this.inboundDebounceMs === 0) {
      void this.flush(stream)
      return
    }
    entry.cancelTimer = this.scheduleTimer(this.inboundDebounceMs, () => {
      void this.flush(stream)
    })
  }

  pendingCount(stream?: Ref): number {
    if (stream !== undefined) {
      return this.pendingByStream.get(stream)?.changes.size ?? 0
    }
    let total = 0
    for (const entry of this.pendingByStream.values()) total += entry.changes.size
    return total
  }

  async flush(stream?: Ref): Promise<Array<{ stream: Ref, count: number }>> {
    const targets = stream !== undefined
      ? (this.pendingByStream.has(stream) ? [stream] : [])
      : [...this.pendingByStream.keys()]
    const flushed: Array<{ stream: Ref, count: number }> = []
    for (const target of targets) {
      const entry = this.pendingByStream.get(target)
      if (!entry) continue
      entry.cancelTimer?.()
      this.pendingByStream.delete(target)
      const batch = [...entry.changes.values()]
      if (batch.length === 0) continue
      const handler = entry.onFlush ?? this.onFlush
      if (handler) {
        await handler(target, batch, entry.source)
      }
      const receivedAt = this.nowMs()
      if (this.hookBus) {
        for (const change of batch) {
          await this.hookBus
            .emit('onEventIngested', {
              source: entry.source,
              stream: target,
              change,
              receivedAt,
            })
            .catch(() => {})
        }
      }
      flushed.push({ stream: target, count: batch.length })
    }
    return flushed
  }

  dedupeBidirectional(
    nativeChanges: readonly Change[],
    incomingChanges: readonly Change[],
    confirmedAliases: StreamAliasMap,
    toleranceMs = this.bidirectionalDedupeToleranceMs,
  ) {
    return reconcileBeforeIngest(nativeChanges, incomingChanges, confirmedAliases, { toleranceMs })
  }

  enqueueVerificationRetry(input: {
    connectorId: string
    stream: Ref
    change: Change
    error?: string
  }): VerificationRetryItem {
    const key = `${input.connectorId}::${input.stream}::${input.change.id}`
    const existing = this.retryQueue.get(key)
    const item: VerificationRetryItem = existing
      ? {
          ...existing,
          attempts: existing.attempts + 1,
          ...(input.error !== undefined ? { lastError: input.error } : {}),
        }
      : {
          id: key,
          connectorId: input.connectorId,
          stream: input.stream,
          change: input.change,
          attempts: 0,
          ...(input.error !== undefined ? { lastError: input.error } : {}),
          enqueuedAt: this.nowMs(),
        }
    this.retryQueue.set(key, item)
    return item
  }

  listVerificationRetries(): VerificationRetryItem[] {
    return [...this.retryQueue.values()]
  }

  async runVerificationRetries(
    verifyItem: (item: VerificationRetryItem) => Promise<boolean>,
    options: { maxAttempts?: number } = {},
  ): Promise<{ succeeded: string[], requeued: string[], dropped: string[] }> {
    const maxAttempts = Math.max(1, options.maxAttempts ?? 3)
    const snapshot = [...this.retryQueue.values()]
    const succeeded: string[] = []
    const requeued: string[] = []
    const dropped: string[] = []
    for (const item of snapshot) {
      let ok = false
      let errText: string | undefined
      try {
        ok = await verifyItem(item)
      } catch (err) {
        errText = err instanceof Error ? err.message : String(err)
      }
      if (ok) {
        this.retryQueue.delete(item.id)
        succeeded.push(item.id)
        continue
      }
      const nextAttempts = item.attempts + 1
      if (nextAttempts >= maxAttempts) {
        this.retryQueue.delete(item.id)
        dropped.push(item.id)
      } else {
        this.retryQueue.set(item.id, {
          ...item,
          attempts: nextAttempts,
          ...(errText !== undefined ? { lastError: errText } : {}),
        })
        requeued.push(item.id)
      }
    }
    return { succeeded, requeued, dropped }
  }

  close(): void {
    for (const entry of this.pendingByStream.values()) {
      entry.cancelTimer?.()
    }
    this.pendingByStream.clear()
    this.retryQueue.clear()
  }
}
