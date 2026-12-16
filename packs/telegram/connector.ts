import { randomUUID } from 'node:crypto'
import {
  type Change, type Conversation, createManualDelivery, type Link, type ManualDelivery, type ManualTarget, type Page,
  parseRef, type Participant, type Probe, type Ref, sha256Hex, type UserSessionConnector, WatchCursorExpired,
} from '../../core/sdk/index.ts'
import {
  type TelegramApi, TelegramApiError, type TelegramMessage, type TelegramPeer, telegramRevokedCodes, type TelegramUpdate,
} from './api.ts'
import type { TelegramConfig, TelegramInstallation } from './manifest.ts'
import { normalizeTelegramMessage, telegramDeletion, telegramRef, type TelegramContext } from './normalize.ts'

const day = 86_400_000
const pageSize = 100
const indexLimit = 50_000
const noAccess: Probe = { live: 'none', history: 'none', actions: {} }
const parseCursor = (page: string) => {
  const offsetId = Number(page)
  if (!Number.isSafeInteger(offsetId) || offsetId <= 0) throw new Error('Invalid Telegram history cursor')
  return offsetId
}

export interface TelegramConnectorOptions {
  readonly installation: TelegramInstallation
  readonly config: TelegramConfig
  readonly api: TelegramApi
  /** Host owner allowed to approve sends. */
  readonly owner?: string
  readonly writeEnabled: boolean
  readonly now?: () => number
}

export class TelegramUserConnector implements UserSessionConnector {
  readonly archiveAccess = 'private' as const
  readonly deliveryMode = 'push' as const
  readonly watchResume = 'history' as const
  readonly initialHistoryMs = 90 * day
  readonly manualDelivery: ManualDelivery
  private readonly install: TelegramInstallation
  private readonly config: TelegramConfig
  private readonly api: TelegramApi
  private readonly ctx: TelegramContext
  private readonly grant: string
  private readonly now: () => number
  private readonly peers = new Map<string, TelegramPeer>()
  private readonly directoryPages = new Map<string, { refs: Ref[], start: number }>()
  /** Private chats and basic groups report deletions by message id only. */
  private readonly origin = new Map<number, { peer: string, sender: string }>()
  private member?: { at: number, value: { owner: Ref, grantVersion: string } }
  private floodUntil = 0
  private listening?: AbortController
  private revoked = false

  constructor(options: TelegramConnectorOptions) {
    const { installation, config, api } = options
    this.install = installation
    this.config = config
    this.api = api
    this.now = options.now ?? Date.now
    this.ctx = { selfId: installation.userId }
    this.grant = sha256Hex(JSON.stringify([installation.userId, installation.apiId, sha256Hex(installation.session)]))
    const targets = new Map<Ref, ManualTarget>(config.sendTargets.filter(id => !config.excludePeers.includes(id)).map(id => [
      telegramRef(this.ctx, 'conversation', id),
      { id, kind: id.startsWith('-') ? 'group' : 'dm', allowSend: true, message: (msg: string) => telegramRef(this.ctx, 'message', id + '/' + msg) },
    ]))
    this.manualDelivery = createManualDelivery(targets, 'manual-only:v1:' + this.grant, {
      send: async (target, text) => {
        const sent = await this.call(() => this.api.send(target.id, text))
        return sent && sent.peer === target.id && sent.out ? String(sent.id) : undefined
      },
      verify: async (target, id, textHash) => {
        const [message] = await this.call(() => this.api.messages(target.id, [Number(id)]))
        return message?.id === Number(id) && message.peer === target.id && message.out && !message.editDate &&
          sha256Hex(message.text) === textHash
      },
    }, options.owner, options.writeEnabled, () => { if (this.revoked) throw new Error('Telegram access revoked') })
  }

  /** Long FLOOD_WAITs park the whole connector until Telegram allows calls again. */
  private async call<T>(work: () => Promise<T>): Promise<T> {
    if (this.revoked) throw new Error('Telegram access revoked')
    if (this.now() < this.floodUntil) throw new TelegramApiError('FLOOD_WAIT', Math.ceil((this.floodUntil - this.now()) / 1000))
    try { return await work() } catch (error) {
      if (error instanceof TelegramApiError && error.code === 'FLOOD_WAIT' && error.waitSeconds) {
        this.floodUntil = Math.max(this.floodUntil, this.now() + error.waitSeconds * 1000)
      }
      throw error
    }
  }

  async me() {
    const now = this.now()
    if (!this.revoked && this.member && now - this.member.at < 60_000) return this.member.value
    const self = await this.call(() => this.api.me())
    if (self.id !== this.install.userId) {
      this.member = undefined
      throw new TelegramApiError('ACCOUNT_MISMATCH')
    }
    this.member = { at: now, value: { owner: telegramRef(this.ctx, 'participant', self.id), grantVersion: this.grant } }
    return this.member.value
  }

  async status(): Promise<{ link: Link }> {
    if (this.revoked) return { link: 'revoked' }
    try {
      await this.me()
      return { link: 'online' }
    } catch (error) {
      const code = error instanceof TelegramApiError ? error.code : ''
      return { link: telegramRevokedCodes.has(code) || code === 'ACCOUNT_MISMATCH' ? 'revoked' : 'offline' }
    }
  }

  private peer(ref: Ref): string | null {
    try {
      const parts = parseRef(ref)
      return parts.platform === 'telegram' && parts.tenant === this.install.userId && parts.kind === 'conversation' &&
        /^-?[1-9]\d{0,19}$/u.test(parts.nativeId) && !this.config.excludePeers.includes(parts.nativeId) &&
        ref === telegramRef(this.ctx, 'conversation', parts.nativeId) ? parts.nativeId : null
    } catch { return null }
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
      const dialogs = await this.call(() => this.api.dialogs())
      this.peers.clear()
      for (const peer of dialogs) {
        if (this.config.excludePeers.includes(peer.id) || (peer.kind === 'channel' && !this.config.includeBroadcastChannels)) continue
        this.peers.set(peer.id, peer)
      }
      refs = [...this.peers.keys()].map(id => telegramRef(this.ctx, 'conversation', id))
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
    return { ref, kind: peer.kind === 'user' ? 'dm' : 'group', title: id === this.install.userId ? 'Saved Messages' : peer.title }
  }

  async participant(ref: Ref): Promise<Participant | null> {
    try {
      const parts = parseRef(ref)
      if (parts.platform !== 'telegram' || parts.tenant !== this.install.userId || parts.kind !== 'participant') return null
      const peer = this.peers.get(parts.nativeId)
      if (parts.nativeId === this.install.userId) return { ref, displayName: this.install.label, kind: 'human' }
      return peer ? { ref, displayName: peer.title, kind: peer.bot ? 'bot' : 'human' } : null
    } catch { return null }
  }

  async probe(ref: Ref): Promise<Probe> {
    const id = this.peer(ref)
    if (!id || this.revoked || !this.peers.has(id)) return noAccess
    return { live: 'push', history: 'range', actions: this.manualDelivery.targets.includes(ref) ? { send: 'user' } : {} }
  }

  private remember(m: TelegramMessage) {
    if (m.peer.startsWith('-100')) return
    if (this.origin.size >= indexLimit) this.origin.delete(this.origin.keys().next().value!)
    this.origin.set(m.id, { peer: m.peer, sender: m.sender })
  }

  async backfill(stream: Ref, from: string, to: string, page?: string): Promise<Page<Change>> {
    const peer = this.peer(stream)
    if (!peer || !this.peers.has(peer)) throw new Error('Unknown Telegram dialog')
    const member = await this.me()
    const start = Math.floor(Date.parse(from) / 1000), end = Math.floor(Date.parse(to) / 1000)
    const batch = await this.call(() => this.api.history(peer, page
      ? { limit: pageSize, offsetId: parseCursor(page) }
      : { limit: pageSize, offsetDate: end + 1 }))
    const items: Change[] = []
    for (const message of batch) {
      if (message.peer !== peer) throw new Error('Telegram history returned another dialog')
      if (message.date < start || message.date > end) continue
      this.remember(message)
      items.push(...normalizeTelegramMessage(message, this.ctx))
    }
    const oldest = batch.at(-1)
    const next = batch.length === pageSize && oldest && oldest.date >= start ? String(oldest.id) : undefined
    if ((await this.me()).grantVersion !== member.grantVersion) throw new WatchCursorExpired('Telegram account changed')
    items.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
    return { items, ...(next && next !== page ? { next } : {}), gaps: [] }
  }

  private live(update: TelegramUpdate): Change[] {
    if (update.kind === 'deleted') {
      const at = new Date(this.now()).toISOString()
      return update.ids.flatMap(id => {
        const known = update.peer ? { peer: update.peer, sender: update.peer } : this.origin.get(id)
        return known && this.included(known.peer) ? [telegramDeletion(this.ctx, known.peer, id, known.sender, at)] : []
      })
    }
    if (!this.included(update.message.peer)) return []
    this.remember(update.message)
    const rows = normalizeTelegramMessage(update.message, this.ctx)
    return update.kind === 'edited' ? rows.filter(row => row.kind === 'message.edited') : rows.filter(row => row.kind === 'message.created')
  }

  private included(peer: string) {
    const known = this.peers.get(peer)
    return !this.config.excludePeers.includes(peer) && (known ? known.kind !== 'channel' || this.config.includeBroadcastChannels : true)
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
      for await (const update of this.api.updates(controller.signal)) {
        for (const row of this.live(update)) {
          if ((await this.me()).grantVersion !== member.grantVersion) throw new WatchCursorExpired('Telegram account changed')
          if (controller.signal.aborted) return
          yield row
        }
      }
    } finally {
      controller.abort()
      signal?.removeEventListener('abort', stop)
      this.listening = undefined
    }
  }

  async write() { return { state: 'unsupported' as const } }
  async reconcile() { return { state: 'unknown' as const } }

  async revoke() {
    this.revoked = true
    this.member = undefined
    this.listening?.abort()
    this.peers.clear()
    this.origin.clear()
    this.directoryPages.clear()
    await this.api.close()
  }
}
