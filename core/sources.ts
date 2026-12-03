import type { Clock, Gap, Link, UserSessionConnector } from './ports.ts'
import { WatchCursorExpired } from './ports.ts'
import { connectorStatus } from './api-schemas.ts'
import type { ApiEvent } from './api-schemas.ts'
import { changeSchema } from './domain.ts'
import type { Change, Ref } from './domain.ts'
import type { Store } from './storage/store.ts'

const overlapMs = 60_000
const pollMs = 5_000
interface Session {
  abort: AbortController
  reader: AsyncIterator<Change>
  buffer?: Change[]
  done?: Promise<void>
}
export type OnArchivedChange = (source: string, sessionOwner: Ref, row: Change, receivedAt: number) => void

export class SourceRunner {
  private name: string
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
  private lastStatus?: string
  private sessionOwner?: Ref
  private grantVersion?: string
  private cursorSource: string
  private onArchived?: OnArchivedChange

  constructor(name: string, connector: UserSessionConnector, clock: Clock, store: Store,
    publish: (event: ApiEvent) => void, onArchived?: OnArchivedChange) {
    this.name = name
    this.cursorSource = name
    this.connector = connector
    this.clock = clock
    this.store = store
    this.publish = publish
    this.onArchived = onArchived
  }
  private ingest(row: Change, canonical: Ref, live: boolean, at: string) {
    const owner=this.sessionOwner
    return this.store.ingest(this.name,row,canonical,live,at,owner,this.cursorSource,()=>{
      if (owner) this.onArchived?.(this.name,owner,{...row,stream:canonical},Date.parse(at))
    })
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
    this.people.add(ref)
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
    this.aliases.set(alias, canonical)
    return canonical
  }
  private async live(row: Change) {
    const stream = await this.register(row.stream)
    await this.registerPerson(row.author)
    await this.verifySession()
    const at = this.clock.now().toISOString()
    if (this.store.transaction(() => this.ingest(row, stream, true, at))) {
      this.publish({ type: 'change.ingested', data: { ...row, stream } })
    }
  }
  private async consume(session: Session) {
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
        this.announce()
      }
    }
  }
  private async disconnect() {
    const session = this.session
    if (!session) return
    this.session = undefined
    session.abort.abort()
    try { await session.reader.return?.() } finally { await session.done }
  }
  private async backfill(canonical: Ref, until: string) {
    const saved = this.store.checkpoint(this.cursorSource, canonical)
    const from = new Date(Math.max(0, saved ? Date.parse(saved.source_updated_at) - overlapMs : 0)).toISOString()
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
      const at = this.clock.now().toISOString()
      const added = this.store.transaction(() => {
        const events: Change[] = []
        rows.forEach((row, i) => {
          const stream = mapped[i]!
          if (this.ingest(row, stream, false, at)) events.push({ ...row, stream })
          cursor = row.cursor ?? cursor
        })
        const gaps = result.next ? result.gaps : [...reported.values()]
        const completedFrom = result.next ? undefined : from
        if (forward) {
          // Until the last page succeeds only the previous window is known complete.
          this.store.finishPage(this.cursorSource, canonical, gaps, result.next ? forward.watermark : until, cursor, at, completedFrom)
        } else {
          // A historical row's opaque cursor cannot supersede the forward checkpoint.
          this.store.recordPageGaps(this.cursorSource, canonical, gaps, until, at, completedFrom)
        }
        return events
      })
      for (const data of added) this.publish({ type: 'change.ingested', data })
      page = result.next
    } while (page && !this.stopped)
  }
  private async connect() {
    const member=await this.connector.me()
    this.sessionOwner=member.owner
    this.grantVersion=member.grantVersion
    this.cursorSource=this.store.accountCheckpoint(this.name,member.owner)
    const until = this.clock.now().toISOString()
    const abort = new AbortController()
    const cursor = this.expiredCursor ? undefined : this.store.checkpoint(this.cursorSource)?.cursor ?? undefined
    this.expiredCursor = false
    let reader: AsyncIterator<Change>
    try { reader = this.connector.watch(cursor, abort.signal)[Symbol.asyncIterator]() }
    catch (error) {
      if (!cursor || !(error instanceof WatchCursorExpired)) throw error
      reader = this.connector.watch(undefined, abort.signal)[Symbol.asyncIterator]()
    }
    const session: Session = { abort, buffer: [], reader }
    this.session = session
    session.done = this.consume(session)
    this.aliases.clear()
    this.people.clear()
    await this.registerPerson(this.sessionOwner)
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
    for (const row of session.buffer!) {
      if (this.stopped) return
      await this.live(row)
    }
    session.buffer = undefined
  }
  private async check() {
    if (this.stopped) return
    try {
      const { link } = await this.connector.status()
      const retry = this.error !== undefined
      this.link = link
      this.error = undefined
      if (retry || link === 'offline' || link === 'revoked') await this.disconnect()
      if (this.session && !await this.sameSession()) await this.disconnect()
      if (!this.session && !this.stopped && (link === 'online' || link === 'degraded')) await this.connect()
    } catch (error) {
      this.link = 'degraded'
      this.error = String(error)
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
      if (!this.stopped) this.cancelPoll = this.clock.schedule(pollMs, tick)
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
