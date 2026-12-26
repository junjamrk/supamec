import { randomUUID } from 'node:crypto'
import {
  type Change, type Conversation, type Link, matchesSourceMessage, type Op, type Page, parseRef,
  type Participant, type Probe, type Ref, type SentRecord, sha256Hex, type UserSessionConnector, WatchCursorExpired, type WriteResult,
} from '../../core/sdk/index.ts'
import {
  reduceTelegramError, type TelegramApi, TelegramApiError, type TelegramMessage, type TelegramPeer, telegramRevokedCodes, type TelegramUpdate,
} from './api.ts'
import type { TelegramConfig, TelegramInstallation } from './manifest.ts'
import { normalizeTelegramMessage, telegramDeletion, telegramMessageRef, telegramRef, type TelegramContext } from './normalize.ts'

const day = 86_400_000
const pageSize = 100
const indexLimit = 50_000
const sendIntervalMs = 5_000
/** A claimed message is sent within seconds, unless the Mac slept in between. */
const sendWindowMs = 3_600_000
const noAccess: Probe = { live: 'none', history: 'none', actions: {} }
const validId = (id: number) => Number.isSafeInteger(id) && id > 0 && id <= 2_147_483_647
const parseCursor = (page: string) => {
  const offsetId = Number(page)
  if (!validId(offsetId) || String(offsetId) !== page) throw new Error('Invalid Telegram history cursor')
  return offsetId
}

export interface TelegramConnectorOptions {
  readonly installation: TelegramInstallation
  readonly config: TelegramConfig
  readonly api: TelegramApi
  readonly owner: string
  readonly writeEnabled: boolean
  readonly isCurrent: () => boolean
  readonly now: () => number
}

interface Delivery {
  peer: string
  hash: string
  id?: number
  pending?: Promise<WriteResult>
}

export class TelegramUserConnector implements UserSessionConnector {
  readonly archiveAccess = 'private' as const
  readonly readingEdits = { kind: 'creation-time' } satisfies UserSessionConnector['readingEdits']
  readonly deliveryMode = 'push' as const
  readonly watchResume = 'history' as const
  readonly initialHistoryMs = 90 * day
  readonly #api: TelegramApi
  private readonly ctx: TelegramContext
  private readonly config: TelegramConfig
  private readonly label: string
  private readonly owner: Ref
  private readonly grant: string
  private readonly now: () => number
  private readonly isCurrent: () => boolean
  private readonly writable: boolean
  get ownerDeliveryEnabled() { return this.writable }
  private readonly peers = new Map<string, TelegramPeer>()
  /** Complete lists Telegram returned. People seen speaking are not a member list. */
  private readonly groupRoster = new Map<string, Set<Ref>>()
  private readonly directoryPages = new Map<string, { refs: Ref[], start: number }>()
  private readonly origin = new Map<string, { peer: string, sender: string }>()
  private readonly authors = new Map<Ref, Participant>()
  private readonly deliveries = new Map<string, Delivery>()
  private listing?: Promise<void>
  private verifiedUntil = 0
  private floodUntil = 0
  private nextSendAt = 0
  private sending = false
  private listening?: AbortController
  private revoked = false

  constructor(options: TelegramConnectorOptions) {
    const { installation, config, api } = options
    this.#api = api
    this.config = config
    this.now = options.now
    this.isCurrent = options.isCurrent
    this.writable = options.writeEnabled === true && Boolean(options.owner?.trim())
    this.ctx = { selfId: installation.userId }
    this.label = installation.label
    this.owner = telegramRef(this.ctx, 'participant', installation.userId)
    this.grant = sha256Hex(JSON.stringify([options.owner, installation.userId, installation.apiId, sha256Hex(installation.session)]))
  }

  private active() {
    try { return !this.revoked && this.isCurrent() } catch { return false }
  }

  private async call<T>(work: () => Promise<T>): Promise<T> {
    if (!this.active()) throw new TelegramApiError('SESSION_REVOKED')
    const wait = this.floodUntil - this.now()
    if (wait > 0) throw new TelegramApiError('FLOOD_WAIT', Math.ceil(wait / 1000))
    try {
      const value = await work()
      if (!this.active()) throw new TelegramApiError('SESSION_REVOKED')
      return value
    } catch (error) {
      const failure = reduceTelegramError(error)
      if (failure.waitSeconds) this.floodUntil = Math.max(this.floodUntil, this.now() + failure.waitSeconds * 1000)
      if (telegramRevokedCodes.has(failure.code) || failure.code === 'ACCOUNT_MISMATCH') this.verifiedUntil = 0
      throw failure
    }
  }

  async me(fresh = false) {
    if (!fresh && this.now() < this.verifiedUntil) {
      if (!this.active()) throw new TelegramApiError('SESSION_REVOKED')
    } else {
      this.verifiedUntil = 0
      const self = await this.call(() => this.#api.me())
      if (self.id !== this.ctx.selfId || self.bot) throw new TelegramApiError('ACCOUNT_MISMATCH')
      this.verifiedUntil = this.now() + 60_000
    }
    return { owner: this.owner, grantVersion: this.grant }
  }

  async status(): Promise<{ link: Link }> {
    try {
      await this.me(true)
      return { link: 'online' }
    } catch (error) {
      const code = reduceTelegramError(error).code
      return { link: telegramRevokedCodes.has(code) || code === 'ACCOUNT_MISMATCH' ? 'revoked' : 'offline' }
    }
  }

  private included(id: string) {
    const peer = this.peers.get(id)
    return !!peer && !this.config.excludePeers.includes(id) && (peer.kind !== 'channel' || this.config.includeBroadcastChannels)
  }

  private peer(ref: Ref): string | null {
    try {
      const { nativeId } = parseRef(ref)
      return this.active() && this.included(nativeId) && ref === telegramRef(this.ctx, 'conversation', nativeId) ? nativeId : null
    } catch { return null }
  }

  private canSend(id: string) {
    const peer = this.peers.get(id)
    return this.writable && !this.revoked && !!peer && !peer.bot && (peer.kind === 'user' || peer.kind === 'group')
  }

  private async refresh() {
    if (this.listing) return this.listing
    this.listing = this.call(() => this.#api.dialogs()).then(async dialogs => {
      await this.me(true)
      this.peers.clear()
      for (const peer of dialogs) {
        const id = Number(peer.id)
        if (!Number.isSafeInteger(id) || !id || String(id) !== peer.id || this.config.excludePeers.includes(peer.id)) continue
        this.peers.set(peer.id, peer)
      }
    })
    try { await this.listing } finally { this.listing = undefined }
  }

  async streams(cursor?: string): Promise<Page<Ref>> {
    await this.me()
    let refs: Ref[], start = 0
    if (cursor !== undefined) {
      const saved = this.directoryPages.get(cursor)
      if (!saved) throw new Error('Invalid Telegram directory continuation')
      this.directoryPages.delete(cursor)
      ;({ refs, start } = saved)
    } else {
      await this.refresh()
      refs = [...this.peers.keys()].filter(id => this.included(id)).map(id => telegramRef(this.ctx, 'conversation', id))
    }
    const items = refs.slice(start, start + pageSize)
    if (start + items.length >= refs.length) return { items, gaps: [] }
    const next = randomUUID()
    if (this.directoryPages.size >= 64) this.directoryPages.delete(this.directoryPages.keys().next().value!)
    this.directoryPages.set(next, { refs, start: start + items.length })
    return { items, next, gaps: [] }
  }

  async resolve(alias: Ref) { return this.peer(alias) ? alias : null }

  async conversation(ref: Ref): Promise<Conversation | null> {
    const id = this.peer(ref)
    const peer = id ? this.peers.get(id) : undefined
    if (!id || !peer) return null
    const title = id === this.ctx.selfId ? 'Saved Messages' : peer.title
    if (peer.kind !== 'user') {
      const known = this.groupRoster.get(id)
      return { ref, kind: 'group', title, ...(known && known.size >= 2 ? { members: [...known].sort() } : {}) }
    }
    const members = id === this.ctx.selfId ? [this.owner] : [this.owner, telegramRef(this.ctx, 'participant', id)]
    return { ref, kind: 'dm', title, members }
  }

  async participant(ref: Ref): Promise<Participant | null> {
    if (!this.active()) return null
    if (ref === this.owner) return { ref, displayName: this.label, kind: 'human' }
    try {
      const { nativeId } = parseRef(ref)
      if (ref !== telegramRef(this.ctx, 'participant', nativeId) || this.config.excludePeers.includes(nativeId)) return null
      const peer = this.peers.get(nativeId)
      if (peer?.kind === 'user') return { ref, displayName: peer.title, kind: peer.bot ? 'bot' : 'human' }
      return this.authors.get(ref) ?? null
    } catch { return null }
  }

  async probe(ref: Ref, options?: { audience: boolean }): Promise<Probe> {
    const id = this.peer(ref)
    if (!id) return noAccess
    const send = this.canSend(id)
    const peer = this.peers.get(id)
    let groupMembers: Ref[] | undefined
    if (options?.audience && peer?.kind === 'group' && this.#api.members) {
      try {
        // E5 Safety: fail closed (omit groupMembers) whenever live roster API fails or truncates!
        const fetchedRaw = await this.call(() => this.#api.members!(id))
        const complete = 'members' in fetchedRaw ? fetchedRaw.complete : true
        const fetched = 'members' in fetchedRaw ? fetchedRaw.members : fetchedRaw
        if (complete && fetched.length > 0) {
          const roster = new Set<Ref>([this.owner])
          for (const m of fetched) {
            if (!m.bot) roster.add(telegramRef(this.ctx, 'participant', m.id))
          }
          if (roster.size >= 2) {
            groupMembers = [...roster].sort()
            this.groupRoster.set(id, new Set(groupMembers))
          }
        }
      } catch { /* Fail closed: never return partial observed speakers as full groupMembers. */ }
    }
    return {
      live: 'push', history: 'range', actions: send ? { send: 'user' } : {},
      ...(groupMembers ? { groupMembers } : {}),
    }
  }

  private remember(m: TelegramMessage) {
    if (m.senderName && m.sender !== this.ctx.selfId && !this.config.excludePeers.includes(m.sender)) {
      if (this.authors.size >= indexLimit) this.authors.delete(this.authors.keys().next().value!)
      const ref = telegramRef(this.ctx, 'participant', m.sender)
      this.authors.set(ref, { ref, displayName: m.senderName, kind: m.senderBot ? 'bot' : 'human' })
    }
    // Channel message numbers are scoped to the channel. Other deletions only carry the account-wide number.
    const key = Number(m.peer) < -1_000_000_000_000 ? m.peer + '/' + m.id : String(m.id)
    if (this.origin.size >= indexLimit) this.origin.delete(this.origin.keys().next().value!)
    this.origin.set(key, { peer: m.peer, sender: m.sender })
  }

  async backfill(stream: Ref, from: string, to: string, page?: string): Promise<Page<Change>> {
    const peer = this.peer(stream)
    if (!peer) throw new Error('Unknown Telegram dialog')
    const member = await this.me(true)
    const start = Math.floor(Date.parse(from) / 1000), end = Math.floor(Date.parse(to) / 1000)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) throw new Error('Invalid Telegram history range')
    const offsetId = page !== undefined ? parseCursor(page) : undefined
    const batch = await this.call(() => this.#api.history(peer, offsetId !== undefined
      ? { limit: pageSize, offsetId }
      : { limit: pageSize, offsetDate: end + 1 }))
    if ((await this.me(true)).grantVersion !== member.grantVersion || !this.included(peer)) throw new WatchCursorExpired('Telegram account changed')
    if (batch.some(message => message.peer !== peer || !validId(message.id))) throw new Error('Invalid Telegram history response')
    if (offsetId !== undefined && batch.some(message => message.id >= offsetId)) {
      return { items: [], gaps: [{ from, to, reason: 'Telegram history did not advance' }] }
    }
    const items: Change[] = []
    for (const message of batch) {
      if (message.date < start || message.date > end) continue
      this.remember(message)
      items.push(...normalizeTelegramMessage(message, this.ctx))
    }
    const oldest = batch.at(-1)
    const next = batch.length === pageSize && oldest && oldest.date >= start ? String(oldest.id) : undefined
    items.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
    return { items, ...(next ? { next } : {}), gaps: [] }
  }

  private live(update: TelegramUpdate): Change[] {
    if (update.kind === 'deleted') {
      const at = new Date(this.now()).toISOString()
      return update.ids.flatMap(id => {
        const known = update.peer
          ? this.origin.get(update.peer + '/' + id) ?? { peer: update.peer, sender: update.peer }
          : this.origin.get(String(id))
        return known && this.included(known.peer) ? [telegramDeletion(this.ctx, known.peer, id, known.sender, at)] : []
      })
    }
    if (!this.included(update.message.peer)) return []
    this.remember(update.message)
    const rows = normalizeTelegramMessage(update.message, this.ctx)
    return update.kind === 'edited' ? rows.filter(row => row.kind === 'message.edited') : rows.filter(row => row.kind === 'message.created')
  }

  async *watch(_cursor?: string, signal?: AbortSignal): AsyncGenerator<Change> {
    if (this.listening) throw new Error('Telegram listener already owned')
    const controller = new AbortController()
    this.listening = controller
    const stop = () => controller.abort()
    signal?.addEventListener('abort', stop, { once: true })
    try {
      if (signal?.aborted) return
      const member = await this.me()
      for await (const update of this.#api.updates(controller.signal)) {
        if (controller.signal.aborted) return
        const id = update.kind === 'deleted' ? update.peer : update.message.peer
        if (id && !this.config.excludePeers.includes(id) && !this.peers.has(id)) await this.refresh()
        for (const row of this.live(update)) {
          if ((await this.me()).grantVersion !== member.grantVersion) throw new WatchCursorExpired('Telegram account changed')
          if (controller.signal.aborted) return
          yield row
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error instanceof WatchCursorExpired ? error : reduceTelegramError(error)
    } finally {
      controller.abort()
      signal?.removeEventListener('abort', stop)
      this.listening = undefined
    }
  }

  async historyHead(stream: Ref, owner: Ref, version: string): Promise<number | null> {
    const peer = this.peer(stream)
    if (!peer || owner !== this.owner || version !== this.grant) return null
    try {
      await this.me(true)
      const rows = await this.call(() => this.#api.history(peer, { limit: 1 }))
      await this.me(true)
      const head = rows[0]
      return this.included(peer) && rows.length === 1 && head?.peer === peer && validId(head.id) ? head.id : null
    } catch { return null }
  }

  private async readMessages(peer: string, ids: number[]) {
    const found = new Map<number, Change>()
    await this.me(true)
    for (let start = 0; start < ids.length; start += pageSize) {
      if (!this.included(peer)) throw new TelegramApiError('SESSION_REVOKED')
      const batch = ids.slice(start, start + pageSize)
      const messages = await this.call(() => this.#api.messages(peer, batch))
      for (const message of messages) {
        if (message.peer !== peer || !batch.includes(message.id) || found.has(message.id)) throw new Error('Ambiguous Telegram history')
        const [row] = normalizeTelegramMessage(message, this.ctx)
        if (row) found.set(message.id, row)
      }
    }
    await this.me(true)
    if (!this.included(peer)) throw new TelegramApiError('SESSION_REVOKED')
    return found
  }

  async verifyHistoryWindow(stream: Ref, owner: Ref, version: string, first: number, last: number, matches: (row: Change) => boolean) {
    const peer = this.peer(stream)
    if (!peer || owner !== this.owner || version !== this.grant || !validId(first) || !validId(last) || first > last) return false
    try {
      for (let start = first; start <= last; start += pageSize) {
        const ids = Array.from({ length: Math.min(pageSize, last - start + 1) }, (_, i) => start + i)
        const rows = await this.readMessages(peer, ids)
        if (rows.size !== ids.length || ![...rows.values()].every(matches)) return false
      }
      return await this.historyHead(stream, owner, version) === last
    } catch { return false }
  }

  async confirmMessages(expectedOwner: Ref, rows: readonly Change[]): Promise<Set<Ref>> {
    const stream = rows[0]?.stream
    const peer = stream && this.peer(stream)
    if (expectedOwner !== this.owner || !peer) return new Set()
    try {
      const prior = new Map<number, Change>()
      for (const row of rows) {
        if (row.stream !== stream || row.kind !== 'message.created') continue
        const id = Number(parseRef(row.id).nativeId.split('/')[1])
        if (validId(id) && row.id === telegramMessageRef(this.ctx, peer, id)) prior.set(id, row)
      }
      if (!prior.size) return new Set()
      const current = await this.readMessages(peer, [...prior.keys()])
      const visible = new Set<Ref>()
      for (const [id, row] of current) {
        const saved = prior.get(id)
        if (saved && saved.thread === row.thread && saved.replyTo === row.replyTo && matchesSourceMessage(saved, row)) visible.add(row.id)
      }
      return visible
    } catch { return new Set() }
  }

  private matchesDelivery(entry: Delivery, row: TelegramMessage) {
    return row.peer === entry.peer && row.out === true && row.sender === this.ctx.selfId && !row.senderBot &&
      validId(row.id) && !row.editDate && !row.service && !row.forwarded && !row.replyTo && !row.media && sha256Hex(row.text) === entry.hash
  }

  private async inspect(entry: Delivery): Promise<WriteResult> {
    const { peer, id } = entry
    if (!id || !this.canSend(peer)) return { state: 'unknown' }
    const receipt = telegramMessageRef(this.ctx, peer, id)
    try {
      await this.me(true)
      const rows = await this.call(() => this.#api.messages(peer, [id]))
      await this.me(true)
      const row = rows[0]
      if (this.canSend(peer) && rows.length === 1 && row?.id === id && this.matchesDelivery(entry, row)) {
        return { state: 'confirmed', receipt, evidence: { kind: 'read_back', reference: receipt, version: String(id) } }
      }
    } catch { /* Only the independent read can confirm delivery. */ }
    return { state: 'unknown', evidence: { kind: 'provider_accepted', reference: receipt } }
  }

  async #deliver(entry: Delivery, text: string, key: string, canWrite?: () => boolean): Promise<WriteResult> {
    try { await this.me(true) } catch { return { state: 'denied' } }
    if (!this.canSend(entry.peer) || this.now() < this.nextSendAt || canWrite?.() === false) return { state: 'denied' }
    try {
      const sent = await this.call(() => this.#api.send(entry.peer, text, key))
      if (!sent || !this.matchesDelivery(entry, sent)) return { state: 'unknown' }
      entry.id = sent.id
      return await this.inspect(entry)
    } catch { return { state: 'unknown' } } finally {
      this.nextSendAt = this.now() + sendIntervalMs
    }
  }

  /** 同一账号的连发间隔和限流等待都算在内，自动回复据此先等再复核。 */
  autoSendDelayMs(target: Ref) {
    if (!this.peer(target)) return 0
    // 上一条还在发送中。此时报 0 会让第二条立刻来认领，而写入只会把它直接拒掉。
    return Math.max(0, this.sending ? sendIntervalMs : 0, this.nextSendAt - this.now(), this.floodUntil - this.now())
  }

  async write(target: Ref, op: Op, idempotencyKey: string, grant: string, _audience?: readonly Ref[], canWrite?: () => boolean): Promise<WriteResult> {
    const peer = this.peer(target)
    if (!peer || !this.canSend(peer) || grant !== this.grant || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
      return { state: 'denied' }
    }
    if (op.kind !== 'send' || op.mentions?.length) return { state: 'unsupported' }
    if (typeof op.text !== 'string' || !op.text.trim() || op.text.length > 4096 || 'target' in op) return { state: 'denied' }
    const key = sha256Hex(idempotencyKey)
    const hash = sha256Hex(op.text)
    const existing = this.deliveries.get(key)
    if (existing) {
      if (existing.peer !== peer || existing.hash !== hash) return { state: 'denied' }
      return existing.pending ?? this.inspect(existing)
    }
    if (this.sending || this.now() < this.nextSendAt || this.now() < this.floodUntil) return { state: 'denied' }
    const entry: Delivery = { peer, hash }
    this.deliveries.set(key, entry)
    this.sending = true
    try {
      entry.pending = this.#deliver(entry, op.text, key, canWrite)
      const result = await entry.pending
      if (result.state === 'denied') this.deliveries.delete(key)
      return result
    } finally {
      entry.pending = undefined
      this.sending = false
    }
  }

  /** Telegram keeps no sender id for a message, so the owner's own message with the exact words since the claim counts. */
  private async lookUp({ target, op, at }: SentRecord): Promise<WriteResult> {
    const peer = this.peer(target)
    if (!peer || !this.canSend(peer) || op.kind !== 'send') throw new TelegramApiError('REQUEST_FAILED')
    const entry: Delivery = { peer, hash: sha256Hex(op.text) }
    const from = Math.floor((at - 5000) / 1000), to = Math.ceil((at + sendWindowMs) / 1000)
    let offsetId: number | undefined
    await this.me(true)
    for (let i = 0; i < 20; i++) {
      const batch = await this.call(() => this.#api.history(peer, offsetId === undefined
        ? { limit: pageSize, offsetDate: to + 1 } : { limit: pageSize, offsetId }))
      const found = batch.findLast(row => row.date >= from && row.date <= to && this.matchesDelivery(entry, row))
      if (found) {
        await this.me(true)
        const receipt = telegramMessageRef(this.ctx, peer, found.id)
        return { state: 'confirmed', receipt, evidence: { kind: 'read_back', reference: receipt, version: String(found.id) } }
      }
      const oldest = batch.at(-1)
      if (batch.length < pageSize || !oldest || oldest.date < from || (offsetId !== undefined && oldest.id >= offsetId)) break
      offsetId = oldest.id
    }
    return { state: 'unknown' }
  }

  async reconcile(idempotencyKey: string, sent?: SentRecord): Promise<WriteResult> {
    const entry = this.deliveries.get(sha256Hex(idempotencyKey))
    if (sent && !entry?.pending && !entry?.id) return this.lookUp(sent)
    if (!entry || !this.canSend(entry.peer)) return { state: 'unknown' }
    return entry.pending ?? this.inspect(entry)
  }

  close() { return this.revoke() }

  async revoke() {
    if (this.revoked) return
    this.revoked = true
    this.listening?.abort()
    this.peers.clear()
    this.groupRoster.clear()
    this.origin.clear()
    this.authors.clear()
    this.deliveries.clear()
    this.directoryPages.clear()
    await this.#api.close().catch(() => undefined)
  }
}
