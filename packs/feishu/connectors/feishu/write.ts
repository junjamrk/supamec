import {
  type Change,
  type Clock,
  formatRef,
  type Link,
  type Op,
  opSchema,
  parseRef,
  type Probe,
  type Ref,
  type WriteResult,
} from '../../../../core/sdk/index.ts'
import {
  feishuChatDeeplink,
  isNumericChatId,
  isOpenChatId,
  isOpenMessageId,
  isPermissionError,
  reconcileFallbackMessage,
  submitFallbackWrite,
} from './fallback.ts'
import type { FeishuFallbackClient } from './fallback.ts'
import {
  createLarkCliFallbackClient,
  createLarkCliWriteTransport,
  type LarkCliWriteOptions,
} from './write-cli.ts'
import {
  createEchoHub,
  defaultEchoTimeoutMs,
  deriveFeishuIdempotencyKey,
  readbackLimit,
  type EchoHub,
  type EchoWaiter,
  type FallbackPending,
  type FeishuBridge,
  type FeishuWriterConfig,
  type FeishuWriteTransport,
  type MarkReadPending,
  type MessagePending,
  type ReactPending,
  type ReadbackMessage,
  type ReadbackReaction,
  type RecallPending,
  type WriteEntry,
} from './write-types.ts'

export { FeishuPermissionError, isPermissionError } from './fallback.ts'
export {
  createEchoHub,
  createLarkCliFallbackClient,
  createLarkCliWriteTransport,
  deriveFeishuIdempotencyKey,
}
export type {
  EchoHub,
  EchoWaiter,
  FeishuBridge,
  FeishuWriterConfig,
  FeishuWriteTransport,
  LarkCliWriteOptions,
  ReadbackMessage,
  ReadbackReaction,
}

const controlOrSpacePattern = /[\s\x00-\x1f\x7f]/u
const noAccessProbe: Probe = { live: 'none', history: 'none', actions: {} }

function validNativeId(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || controlOrSpacePattern.test(value)) return undefined
  return value
}

function parseFeishuRef(
  value: string,
  kind: 'conversation' | 'message' | 'participant',
  tenant: string,
): string | null {
  try {
    const parts = parseRef(value)
    if (parts.platform !== 'feishu' || parts.tenant !== tenant || parts.kind !== kind) return null
    return value === formatRef(parts) ? parts.nativeId : null
  } catch {
    return null
  }
}

export class FeishuWriter {
  private readonly tenant: string
  private readonly ownerId: string
  private readonly ownerRef: Ref
  private readonly grantVersion: () => string
  private readonly link: () => Link
  private readonly isRevoked: () => boolean
  private readonly resolveOpenChatId?: (chatId: string) => string | null
  private readonly resolveOpenMessageId?: (messageId: string) => string | null
  private readonly fallbackProfile?: string
  private readonly transport: FeishuWriteTransport
  private readonly bridge?: FeishuBridge
  private readonly fallback?: FeishuFallbackClient
  private readonly echoHub: Pick<EchoHub, 'waitFor'> & Partial<Pick<EchoHub, 'mark' | 'waitSince'>>
  private readonly clock: Clock
  private readonly echoTimeoutMs: number
  private readonly customProbe?: (target: Ref) => Probe | Promise<Probe>
  private readonly entries = new Map<string, WriteEntry>()
  private readonly inFlight = new Map<string, Promise<WriteResult>>()

  constructor(config: FeishuWriterConfig) {
    const timeout = config.echoTimeoutMs ?? defaultEchoTimeoutMs
    if (!Number.isFinite(timeout) || timeout < 0) {
      throw new RangeError('Invalid echoTimeoutMs')
    }
    this.tenant = config.tenant
    this.ownerId = config.ownerId
    this.ownerRef = formatRef({ platform: 'feishu', tenant: config.tenant, kind: 'participant', nativeId: config.ownerId })
    this.grantVersion = config.grantVersion
    this.link = config.link
    this.isRevoked = config.isRevoked
    this.resolveOpenChatId = config.resolveOpenChatId
    this.resolveOpenMessageId = config.resolveOpenMessageId
    this.fallbackProfile = config.fallbackProfile
    this.transport = config.transport
    this.bridge = config.bridge
    this.fallback = config.fallback
    this.echoHub = config.echoHub
    this.clock = config.clock
    this.echoTimeoutMs = timeout
    this.customProbe = config.probe
  }

  private messageRef(messageId: string): Ref {
    return formatRef({ platform: 'feishu', tenant: this.tenant, kind: 'message', nativeId: messageId })
  }

  private openChatAlias(chatId: string): string | null {
    if (isOpenChatId(chatId)) return chatId
    const resolved = this.resolveOpenChatId?.(chatId) ?? null
    return resolved !== null && isOpenChatId(resolved) ? resolved : null
  }

  private openMessageAlias(messageId: string): string | null {
    if (isOpenMessageId(messageId)) return messageId
    const resolved = this.resolveOpenMessageId?.(messageId) ?? null
    return resolved !== null && isOpenMessageId(resolved) ? resolved : null
  }

  private deeplinkFor(chatId: string): string | undefined {
    const alias = this.openChatAlias(chatId)
    if (alias) return feishuChatDeeplink(alias)
    if (isNumericChatId(chatId)) return feishuChatDeeplink(chatId)
    return undefined
  }

  private unsupported(deeplink?: string): WriteResult {
    return deeplink ? { state: 'unsupported', deeplink } : { state: 'unsupported' }
  }

  private settle(idempotencyKey: string, result: WriteResult): WriteResult {
    const existing = this.entries.get(idempotencyKey)
    if (existing?.settled) return existing.result
    this.entries.set(idempotencyKey, { settled: true, result })
    return result
  }

  private waitForEcho(since: number | undefined, match: (change: Change) => boolean): Promise<Change | null> {
    if (since !== undefined && this.echoHub.waitSince) {
      return this.echoHub.waitSince(since, match, this.echoTimeoutMs, this.clock)
    }
    return this.echoHub.waitFor(match, this.echoTimeoutMs, this.clock)
  }

  private extractMentions(mentions: readonly Ref[] | undefined): string[] | null | undefined {
    if (mentions === undefined) return undefined
    const ids: string[] = []
    for (const ref of mentions) {
      const id = parseFeishuRef(ref, 'participant', this.tenant)
      if (!id) return null
      ids.push(id)
    }
    return ids
  }

  async probe(target: Ref): Promise<Probe> {
    const link = this.link()
    if (this.isRevoked() || link === 'revoked') return noAccessProbe
    if (this.customProbe) return await this.customProbe(target)
    const chatId = parseFeishuRef(target, 'conversation', this.tenant)
    if (!chatId || (!isOpenChatId(chatId) && !isNumericChatId(chatId))) return noAccessProbe
    if (link === 'offline') {
      const canFallback = this.fallback !== undefined && this.openChatAlias(chatId) !== null
      const sendMode = canFallback ? 'user' : 'deeplink'
      return {
        live: 'none',
        history: 'none',
        actions: {
          send: sendMode,
          reply: sendMode,
          edit: 'deeplink',
          recall: 'deeplink',
          react: 'deeplink',
          markRead: 'deeplink',
        },
      }
    }
    const bridgeMode = this.bridge ? 'user' : 'deeplink'
    return {
      live: link === 'online' ? 'push' : 'poll',
      history: 'range',
      actions: {
        send: 'user',
        reply: 'user',
        edit: 'deeplink',
        recall: 'user',
        react: bridgeMode,
        markRead: bridgeMode,
      },
    }
  }

  write(target: Ref, op: Op, idempotencyKey: string, grant: string): Promise<WriteResult> {
    if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0) {
      return Promise.reject(new TypeError('Idempotency key must be a non-empty string'))
    }
    let parsedOp: Op
    try {
      parsedOp = opSchema.parse(op)
    } catch (error) {
      return Promise.reject(error)
    }
    if (this.isRevoked() || this.link() === 'revoked' || grant !== this.grantVersion()) {
      return Promise.resolve({ state: 'denied' })
    }
    const active = this.inFlight.get(idempotencyKey)
    if (active) return active
    const existing = this.entries.get(idempotencyKey)
    if (existing) {
      return Promise.resolve(existing.settled ? existing.result : (existing.lastResult ?? { state: 'unknown' }))
    }
    const task = this.executeWrite(target, parsedOp, idempotencyKey).finally(() => {
      this.inFlight.delete(idempotencyKey)
    })
    this.inFlight.set(idempotencyKey, task)
    return task
  }

  private async executeWrite(target: Ref, op: Op, idempotencyKey: string): Promise<WriteResult> {
    const chatId = parseFeishuRef(target, 'conversation', this.tenant)
    if (!chatId) return this.settle(idempotencyKey, this.unsupported())
    const deeplink = this.deeplinkFor(chatId)

    if (op.kind === 'edit') return this.settle(idempotencyKey, this.unsupported(deeplink))

    if (this.link() === 'offline') {
      return await this.executeOfflineWrite(chatId, op, idempotencyKey, deeplink)
    }

    const derivedKey = deriveFeishuIdempotencyKey(idempotencyKey, 0)

    if (op.kind === 'send' || op.kind === 'reply') {
      const mentions = this.extractMentions(op.mentions)
      if (mentions === null) return this.settle(idempotencyKey, this.unsupported(deeplink))
      let replyTargetId: string | undefined
      if (op.kind === 'reply') {
        if (!op.target) return this.settle(idempotencyKey, this.unsupported(deeplink))
        const parsedTarget = parseFeishuRef(op.target, 'message', this.tenant)
        if (!parsedTarget) return this.settle(idempotencyKey, this.unsupported(deeplink))
        replyTargetId = parsedTarget
      }
      const pending: MessagePending = { kind: 'message', chatId }
      this.entries.set(idempotencyKey, { settled: false, pending })
      const since = this.echoHub.mark?.()
      let receiptId: string | undefined
      try {
        const receipt = op.kind === 'send'
          ? await this.transport.send(
              chatId,
              { markdown: op.text },
              { ...(mentions !== undefined ? { mentions } : {}), idempotencyKey: derivedKey },
            )
          : await this.transport.reply(
              chatId,
              replyTargetId!,
              { markdown: op.text },
              {
                ...(op.inThread !== undefined ? { inThread: op.inThread } : {}),
                ...(mentions !== undefined ? { mentions } : {}),
                idempotencyKey: derivedKey,
              },
            )
        receiptId = validNativeId(receipt?.messageId)
      } catch (error) {
        if (isPermissionError(error)) return this.settle(idempotencyKey, { state: 'denied' })
        return await this.reconcile(idempotencyKey)
      }
      if (!receiptId) return await this.reconcile(idempotencyKey)
      pending.receiptId = receiptId
      const receiptRef = this.messageRef(receiptId)
      const echo = await this.waitForEcho(
        since,
        change =>
          change.kind === 'message.created' &&
          change.stream === target &&
          change.id === receiptRef &&
          change.isSelf === true &&
          change.author === this.ownerRef,
      )
      if (echo) return this.settle(idempotencyKey, { state: 'confirmed', receipt: receiptRef })
      return await this.reconcile(idempotencyKey)
    }

    if (op.kind === 'recall') {
      const targetMessageId = parseFeishuRef(op.target, 'message', this.tenant)
      if (!targetMessageId) return this.settle(idempotencyKey, this.unsupported(deeplink))
      const pending: RecallPending = { kind: 'recall', chatId, targetMessageId }
      this.entries.set(idempotencyKey, { settled: false, pending })
      const since = this.echoHub.mark?.()
      try {
        const receipt = await this.transport.recall(chatId, targetMessageId, { idempotencyKey: derivedKey })
        const receiptId = validNativeId(receipt?.messageId)
        if (receiptId) pending.receiptId = receiptId
      } catch (error) {
        if (isPermissionError(error)) return this.settle(idempotencyKey, { state: 'denied' })
        return await this.reconcile(idempotencyKey)
      }
      const echo = await this.waitForEcho(
        since,
        change => change.kind === 'message.recalled' && change.stream === target && change.target === op.target,
      )
      if (echo) {
        return this.settle(idempotencyKey, {
          state: 'confirmed',
          receipt: this.messageRef(pending.receiptId ?? targetMessageId),
        })
      }
      return await this.reconcile(idempotencyKey)
    }

    if (!this.bridge || !op.target) return this.settle(idempotencyKey, this.unsupported(deeplink))
    const targetMessageId = parseFeishuRef(op.target, 'message', this.tenant)
    if (!targetMessageId) return this.settle(idempotencyKey, this.unsupported(deeplink))

    if (op.kind === 'react') {
      if (op.emoji.trim().length === 0) return this.settle(idempotencyKey, this.unsupported(deeplink))
      const pending: ReactPending = { kind: 'react', chatId, targetMessageId, emoji: op.emoji }
      const entry: WriteEntry = { settled: false, pending, lastResult: { state: 'unknown' } }
      this.entries.set(idempotencyKey, entry)
      try {
        const res = await this.bridge.addReaction(chatId, targetMessageId, op.emoji)
        if (res.permissionDenied) return this.settle(idempotencyKey, { state: 'denied' })
        if (!res.ok) return { state: 'unknown' }
      } catch (error) {
        if (isPermissionError(error)) return this.settle(idempotencyKey, { state: 'denied' })
      }
      return await this.reconcile(idempotencyKey)
    }

    const pending: MarkReadPending = { kind: 'markRead', chatId, targetMessageId }
    const entry: WriteEntry = { settled: false, pending, lastResult: { state: 'unknown' } }
    this.entries.set(idempotencyKey, entry)
    try {
      const res = await this.bridge.markRead(chatId, targetMessageId)
      if (res.permissionDenied) return this.settle(idempotencyKey, { state: 'denied' })
      if (res.ok) return this.settle(idempotencyKey, { state: 'confirmed', receipt: this.messageRef(targetMessageId) })
      return { state: 'unknown' }
    } catch (error) {
      if (isPermissionError(error)) return this.settle(idempotencyKey, { state: 'denied' })
      return { state: 'unknown' }
    }
  }

  private async executeOfflineWrite(
    chatId: string,
    op: Op,
    idempotencyKey: string,
    deeplink?: string,
  ): Promise<WriteResult> {
    if (op.kind !== 'send' && op.kind !== 'reply') {
      return this.settle(idempotencyKey, this.unsupported(deeplink))
    }
    const openChatId = this.openChatAlias(chatId)
    if (!this.fallback || !openChatId) {
      return this.settle(idempotencyKey, this.unsupported(deeplink))
    }
    if (op.text.length === 0 || op.text.includes('\0')) {
      return this.settle(idempotencyKey, this.unsupported(deeplink))
    }
    if (this.extractMentions(op.mentions) === null) {
      return this.settle(idempotencyKey, this.unsupported(deeplink))
    }
    let replyMessageId: string | undefined
    if (op.kind === 'reply') {
      if (!op.target) return this.settle(idempotencyKey, this.unsupported(deeplink))
      const parsedTarget = parseFeishuRef(op.target, 'message', this.tenant)
      if (!parsedTarget) return this.settle(idempotencyKey, this.unsupported(deeplink))
      const openMessageId = this.openMessageAlias(parsedTarget)
      if (!openMessageId) return this.settle(idempotencyKey, this.unsupported(deeplink))
      replyMessageId = openMessageId
    }
    const pending: FallbackPending = { kind: 'fallback', openChatId }
    const entry: WriteEntry = { settled: false, pending, lastResult: { state: 'unknown', degraded: true } }
    this.entries.set(idempotencyKey, entry)
    const derivedKey = deriveFeishuIdempotencyKey(idempotencyKey, 0)
    const { result, receiptId } = await submitFallbackWrite(this.fallback, {
      tenant: this.tenant,
      openChatId,
      text: op.text,
      idempotencyKey: derivedKey,
      ...(this.fallbackProfile !== undefined ? { profile: this.fallbackProfile } : {}),
      ...(replyMessageId !== undefined ? { replyMessageId } : {}),
      ...(op.kind === 'reply' && op.inThread !== undefined ? { inThread: op.inThread } : {}),
    })
    if (receiptId) pending.receiptId = receiptId
    if (result.state === 'confirmed' || result.state === 'denied') {
      return this.settle(idempotencyKey, result)
    }
    entry.lastResult = result
    return result
  }

  async reconcile(idempotencyKey: string): Promise<WriteResult> {
    if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0) return { state: 'unknown' }
    const entry = this.entries.get(idempotencyKey)
    if (!entry) return { state: 'unknown' }
    if (entry.settled) return entry.result
    if (this.isRevoked() || this.link() === 'revoked') {
      return entry.lastResult ?? { state: 'unknown' }
    }

    const { pending } = entry
    if (pending.kind === 'fallback') {
      if (!this.fallback) return { state: 'unknown', degraded: true }
      const result = await reconcileFallbackMessage(this.fallback, pending.openChatId, pending.receiptId, this.tenant)
      if (result.state === 'confirmed') return this.settle(idempotencyKey, result)
      entry.lastResult = result
      return result
    }

    if (pending.kind === 'markRead') {
      entry.lastResult = { state: 'unknown' }
      return { state: 'unknown' }
    }

    let rows: readonly ReadbackMessage[]
    try {
      rows = await this.transport.messages(pending.chatId, { limit: readbackLimit })
    } catch {
      entry.lastResult = { state: 'unknown' }
      return { state: 'unknown' }
    }

    if (pending.kind === 'message') {
      if (pending.receiptId !== undefined) {
        const matches = rows.filter(
          row => row.chatId === pending.chatId && row.authorId === this.ownerId && row.messageId === pending.receiptId,
        )
        if (matches.length === 1) {
          return this.settle(idempotencyKey, { state: 'confirmed', receipt: this.messageRef(pending.receiptId) })
        }
      }
      entry.lastResult = { state: 'unknown' }
      return { state: 'unknown' }
    }

    if (pending.kind === 'recall') {
      const matches = rows.filter(
        row => row.chatId === pending.chatId && row.messageId === pending.targetMessageId && row.recalled === true,
      )
      if (matches.length === 1) {
        return this.settle(idempotencyKey, {
          state: 'confirmed',
          receipt: this.messageRef(pending.receiptId ?? pending.targetMessageId),
        })
      }
      entry.lastResult = { state: 'unknown' }
      return { state: 'unknown' }
    }

    const matches = rows.filter(row => row.chatId === pending.chatId && row.messageId === pending.targetMessageId)
    const match = matches[0]
    if (matches.length === 1 && match?.reactions?.some(r => r.authorId === this.ownerId && r.emoji === pending.emoji) === true) {
      return this.settle(idempotencyKey, { state: 'confirmed', receipt: this.messageRef(pending.targetMessageId) })
    }
    entry.lastResult = { state: 'unknown' }
    return { state: 'unknown' }
  }
}
