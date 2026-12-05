import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { commandFor, type Result, type Runner } from '../../adapters/commands.ts'
import { readCommand } from '../../adapters/exec.ts'
import { profileName } from '../../adapters/lark-read-fields.ts'
import { formatRef, opSchema, parseRef } from '../../domain.ts'
import type { Change, Op, Ref } from '../../domain.ts'
import type { Clock, Link, Probe, WriteResult } from '../../ports.ts'
import {
  buildFallbackSendCommand,
  feishuChatDeeplink,
  FeishuPermissionError,
  isNumericChatId,
  isOpenChatId,
  isOpenMessageId,
  isPermissionError,
  reconcileFallbackMessage,
  submitFallbackWrite,
} from './fallback.ts'
import type { FallbackMessage, FallbackSendInput, FeishuFallbackClient } from './fallback.ts'

export { FeishuPermissionError, isPermissionError } from './fallback.ts'

const defaultEchoTimeoutMs = 10_000
const defaultEchoBufferLimit = 256
const readbackLimit = 20
const controlOrSpacePattern = /[\s\x00-\x1f\x7f]/u
const noAccessProbe: Probe = { live: 'none', history: 'none', actions: {} }

export interface ReadbackReaction {
  emoji: string
  authorId: string
}

export interface ReadbackMessage {
  messageId: string
  chatId: string
  authorId: string
  text?: string
  recalled?: boolean
  reactions?: readonly ReadbackReaction[]
}

export interface FeishuWriteTransport {
  send(
    chatId: string,
    body: { markdown: string },
    options: { mentions?: string[], idempotencyKey: string },
  ): Promise<{ messageId: string }>
  reply(
    chatId: string,
    messageId: string,
    body: { markdown: string },
    options: { inThread?: boolean, mentions?: string[], idempotencyKey: string },
  ): Promise<{ messageId: string }>
  recall(
    chatId: string,
    messageId: string,
    options: { idempotencyKey: string },
  ): Promise<{ messageId?: string, recalled?: boolean }>
  messages(
    chatId: string,
    options: { limit: number },
  ): Promise<readonly ReadbackMessage[]>
}

export interface FeishuBridge {
  addReaction(
    chatId: string,
    messageId: string,
    emoji: string,
  ): Promise<{ ok: boolean, permissionDenied?: boolean }>
  markRead(
    chatId: string,
    messageId: string,
  ): Promise<{ ok: boolean, permissionDenied?: boolean }>
}

export type EchoWaiter = (
  match: (change: Change) => boolean,
  timeoutMs: number,
  clock: Clock,
) => Promise<Change | null>

export interface EchoHub {
  push(change: Change): void
  waitFor: EchoWaiter
  mark(): number
  waitSince(
    since: number,
    match: (change: Change) => boolean,
    timeoutMs: number,
    clock: Clock,
  ): Promise<Change | null>
}

export interface FeishuWriterConfig {
  tenant: string
  ownerId: string
  grantVersion: () => string
  link: () => Link
  isRevoked: () => boolean
  resolveOpenChatId?: (chatId: string) => string | null
  resolveOpenMessageId?: (messageId: string) => string | null
  fallbackProfile?: string
  transport: FeishuWriteTransport
  bridge?: FeishuBridge
  fallback?: FeishuFallbackClient
  echoHub: Pick<EchoHub, 'waitFor'> & Partial<Pick<EchoHub, 'mark' | 'waitSince'>>
  clock: Clock
  echoTimeoutMs?: number
  probe?: (target: Ref) => Probe | Promise<Probe>
}

type MessagePending = { kind: 'message', chatId: string, receiptId?: string }
type RecallPending = { kind: 'recall', chatId: string, targetMessageId: string, receiptId?: string }
type ReactPending = { kind: 'react', chatId: string, targetMessageId: string, emoji: string }
type MarkReadPending = { kind: 'markRead', chatId: string, targetMessageId: string }
type FallbackPending = { kind: 'fallback', openChatId: string, receiptId?: string }

type PendingRecord = MessagePending | RecallPending | ReactPending | MarkReadPending | FallbackPending

type WriteEntry =
  | { settled: true, result: WriteResult }
  | { settled: false, pending: PendingRecord, lastResult?: WriteResult }

/**
 * Deterministic 36-char RFC 4122-shaped UUID matching engine/src/execute.ts
 * so Feishu --idempotency-key stays within the 50-char API limit.
 */
export function deriveFeishuIdempotencyKey(idemKey: string, opIndex = 0): string {
  if (typeof idemKey !== 'string' || idemKey.length === 0) {
    throw new TypeError('Idempotency key must be a non-empty string')
  }
  if (!Number.isSafeInteger(opIndex) || opIndex < 0) {
    throw new RangeError('Operation index must be a non-negative safe integer')
  }
  const hex = createHash('sha256').update(`${idemKey}:${opIndex}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

export function createEchoHub(bufferLimit = defaultEchoBufferLimit): EchoHub {
  if (!Number.isSafeInteger(bufferLimit) || bufferLimit < 0) {
    throw new RangeError('Echo buffer limit must be a non-negative safe integer')
  }
  let seq = 0
  const recent: { seq: number, change: Change }[] = []
  const waiters = new Set<{ match: (change: Change) => boolean, resolve: (change: Change) => void }>()

  function waitSince(
    since: number,
    match: (change: Change) => boolean,
    timeoutMs: number,
    clock: Clock,
  ): Promise<Change | null> {
    for (const item of recent) {
      if (item.seq > since && match(item.change)) return Promise.resolve(item.change)
    }
    return new Promise<Change | null>(resolve => {
      let done = false
      const waiter = {
        match,
        resolve(change: Change) {
          if (done) return
          done = true
          cancel()
          resolve(change)
        },
      }
      const cancel = clock.schedule(timeoutMs, () => {
        if (done) return
        done = true
        waiters.delete(waiter)
        resolve(null)
      })
      if (!done) waiters.add(waiter)
    })
  }

  return {
    push(change: Change) {
      seq += 1
      if (bufferLimit > 0) {
        recent.push({ seq, change })
        if (recent.length > bufferLimit) recent.shift()
      }
      for (const waiter of [...waiters]) {
        if (waiter.match(change)) {
          waiters.delete(waiter)
          waiter.resolve(change)
        }
      }
    },
    mark() {
      return seq
    },
    waitSince,
    waitFor(match, timeoutMs, clock) {
      return waitSince(seq, match, timeoutMs, clock)
    },
  }
}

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

const CLI_WRITE_TIMEOUT_MS = 12_000
const CLI_WRITE_MAX_BYTES = 2 * 1024 * 1024

function runWriteProcess(command: string, args: readonly string[]): Promise<Result> {
  return new Promise(resolve => {
    const child = spawn(command, args, {
      shell: false,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, BYTEDCLI_NO_AUTO_UPGRADE: '1' },
    })
    const stop = () => {
      if (!child.pid) return
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL')
      }
    }
    let size = 0
    let overflow = false
    let timedOut = false
    let launchError = ''
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    const collect = (target: Buffer[], chunk: Buffer) => {
      if (overflow) return
      size += chunk.length
      if (size > CLI_WRITE_MAX_BYTES) {
        overflow = true
        stdout.length = 0
        stderr.length = 0
        stop()
        return
      }
      target.push(chunk)
    }
    child.stdout.on('data', data => collect(stdout, data))
    child.stderr.on('data', data => collect(stderr, data))
    child.on('error', (err: NodeJS.ErrnoException) => { launchError = err.code ?? 'SPAWN_ERROR' })
    const timer = setTimeout(() => {
      timedOut = true
      stop()
    }, CLI_WRITE_TIMEOUT_MS)
    child.once('close', code => {
      clearTimeout(timer)
      if (overflow) {
        resolve({ exitCode: 125, stdout: '', stderr: 'CLI response too large' })
        return
      }
      resolve({
        exitCode: timedOut ? 124 : launchError ? 127 : code ?? 1,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8') + (timedOut ? '\nCLI timeout' : launchError),
      })
    })
  })
}

function asObj(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

function isCliPermissionFailure(stdout: string, stderr: string): boolean {
  const combined = `${stdout}\n${stderr}`
  return /permission[_ -]?denied|missing[_ -]?scope|insufficient[_ -]?scope|99991668|99991672|forbidden/iu.test(combined)
}

function extractCliMessageId(payload: unknown): string | undefined {
  const root = asObj(payload)
  if (!root) return undefined
  const data = asObj(root.data)
  const nestedData = asObj(data?.data)
  const candidates = [
    root.message_id,
    root.messageId,
    data?.message_id,
    data?.messageId,
    nestedData?.message_id,
    nestedData?.messageId,
  ]
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim().length > 0) return cand.trim()
  }
  return undefined
}

function extractCliMessages(payload: unknown, openChatId: string): Array<{ messageId: string, chatId: string, authorId: string, text?: string, recalled?: boolean }> {
  const root = asObj(payload)
  if (!root) return []
  const d1 = asObj(root.data)
  const d2 = asObj(d1?.data)
  const rawItems = Array.isArray(d2?.items) ? d2.items : Array.isArray(d1?.items) ? d1.items : []
  const rows: Array<{ messageId: string, chatId: string, authorId: string, text?: string, recalled?: boolean }> = []
  for (const raw of rawItems) {
    const item = asObj(raw)
    if (!item) continue
    const messageId = typeof item.message_id === 'string' ? item.message_id : ''
    if (!messageId) continue
    const sender = asObj(item.sender)
    const authorId = typeof sender?.id === 'string' ? sender.id : ''
    const body = asObj(item.body)
    let text: string | undefined
    if (typeof body?.content === 'string') {
      const parsedBody = asObj(parseJsonSafe(body.content))
      if (typeof parsedBody?.text === 'string') text = parsedBody.text
    }
    rows.push({
      messageId,
      chatId: typeof item.chat_id === 'string' ? item.chat_id : openChatId,
      authorId,
      ...(text !== undefined ? { text } : {}),
      ...(item.deleted === true ? { recalled: true } : {}),
    })
  }
  return rows
}

export interface LarkCliWriteOptions {
  profile?: string
  ownerId?: string
  runner?: Runner
  readRunner?: Runner
}

/**
 * Live `FeishuFallbackClient` backed by `lark-cli` (`buildFallbackSendCommand` + readback via `larkExactHistory`).
 * Never imports or executes outside explicit outbound gate calls.
 */
export function createLarkCliFallbackClient(options: LarkCliWriteOptions = {}): FeishuFallbackClient {
  const validProfile = options.profile ? profileName.parse(options.profile) : undefined
  const execWrite: Runner = options.runner ?? runWriteProcess
  const execRead: Runner = options.readRunner ?? ((cmd, args) => readCommand(cmd, args, { timeoutMs: 8_000, maxBytes: CLI_WRITE_MAX_BYTES }))

  return {
    async send(input: FallbackSendInput): Promise<{ messageId?: string }> {
      const cmd = buildFallbackSendCommand({
        ...input,
        ...(validProfile !== undefined && input.profile === undefined ? { profile: validProfile } : {}),
      })
      const result = await execWrite(cmd.command, cmd.args)
      if (isCliPermissionFailure(result.stdout, result.stderr)) {
        throw new FeishuPermissionError('Feishu CLI write permission denied')
      }
      if (result.exitCode !== 0) {
        throw new Error(`Feishu CLI write failed with exit code ${result.exitCode}`)
      }
      const messageId = extractCliMessageId(parseJsonSafe(result.stdout))
      return messageId ? { messageId } : {}
    },

    async recentMessages(openChatId: string, limit: number): Promise<readonly FallbackMessage[]> {
      if (!isOpenChatId(openChatId)) return []
      const profileOption = `--profile=${validProfile ?? 'default'}`
      const params = {
        container_id_type: 'chat' as const,
        container_id: openChatId,
        sort_type: 'ByCreateTimeDesc' as const,
        page_size: Math.max(1, Math.min(50, Math.floor(limit))),
      }
      const cmd = commandFor('larkExactHistory', { profileOption, historyParams: JSON.stringify(params) })
      const result = await execRead(cmd.command, cmd.args)
      if (result.exitCode !== 0) {
        throw new Error(`Feishu CLI readback failed with exit code ${result.exitCode}`)
      }
      const rows = extractCliMessages(parseJsonSafe(result.stdout), openChatId)
      return rows.map(row => ({
        messageId: row.messageId,
        chatId: row.chatId,
        isSelf: options.ownerId ? row.authorId === options.ownerId : false,
        ...(row.text !== undefined ? { text: row.text } : {}),
      }))
    },
  }
}

/**
 * Live `FeishuWriteTransport` backed by `lark-cli --as user --idempotency-key`.
 * Supports `send`, `reply`, and `messages` readback; `recall` rejects cleanly unless supported.
 */
export function createLarkCliWriteTransport(options: LarkCliWriteOptions = {}): FeishuWriteTransport {
  const validProfile = options.profile ? profileName.parse(options.profile) : undefined
  const fallbackClient = createLarkCliFallbackClient(options)
  const execWrite: Runner = options.runner ?? runWriteProcess

  return {
    async send(chatId, body, sendOpts) {
      if (!isOpenChatId(chatId)) {
        throw new Error('Feishu CLI write requires openChatId (oc_*)')
      }
      const res = await fallbackClient.send({
        openChatId: chatId,
        text: body.markdown,
        idempotencyKey: sendOpts.idempotencyKey,
        ...(validProfile !== undefined ? { profile: validProfile } : {}),
      })
      if (!res.messageId) {
        throw new Error('Feishu CLI send returned no messageId')
      }
      return { messageId: res.messageId }
    },

    async reply(chatId, messageId, body, replyOpts) {
      if (!isOpenChatId(chatId) || !isOpenMessageId(messageId)) {
        throw new Error('Feishu CLI reply requires openChatId (oc_*) and openMessageId (om_*)')
      }
      const res = await fallbackClient.send({
        openChatId: chatId,
        replyMessageId: messageId,
        text: body.markdown,
        idempotencyKey: replyOpts.idempotencyKey,
        ...(replyOpts.inThread !== undefined ? { inThread: replyOpts.inThread } : {}),
        ...(validProfile !== undefined ? { profile: validProfile } : {}),
      })
      if (!res.messageId) {
        throw new Error('Feishu CLI reply returned no messageId')
      }
      return { messageId: res.messageId }
    },

    async recall(_chatId, messageId, _recallOpts) {
      if (!isOpenMessageId(messageId)) {
        throw new Error('Feishu CLI recall requires openMessageId (om_*)')
      }
      const args: string[] = []
      if (validProfile !== undefined) args.push(`--profile=${validProfile}`)
      args.push('api', 'DELETE', `/open-apis/im/v1/messages/${messageId}`, '--as', 'user', '--format', 'json')
      const result = await execWrite('lark-cli', args)
      if (isCliPermissionFailure(result.stdout, result.stderr)) {
        throw new FeishuPermissionError('Feishu CLI recall permission denied')
      }
      if (result.exitCode !== 0) {
        throw new Error(`Feishu CLI recall failed with exit code ${result.exitCode}`)
      }
      return { messageId, recalled: true }
    },

    async messages(chatId, msgOpts) {
      if (!isOpenChatId(chatId)) return []
      const profileOption = `--profile=${validProfile ?? 'default'}`
      const params = {
        container_id_type: 'chat' as const,
        container_id: chatId,
        sort_type: 'ByCreateTimeDesc' as const,
        page_size: Math.max(1, Math.min(50, Math.floor(msgOpts.limit))),
      }
      const cmd = commandFor('larkExactHistory', { profileOption, historyParams: JSON.stringify(params) })
      const execRead: Runner = options.readRunner ?? ((c, a) => readCommand(c, a, { timeoutMs: 8_000, maxBytes: CLI_WRITE_MAX_BYTES }))
      const result = await execRead(cmd.command, cmd.args)
      if (result.exitCode !== 0) {
        throw new Error(`Feishu CLI readback failed with exit code ${result.exitCode}`)
      }
      return extractCliMessages(parseJsonSafe(result.stdout), chatId)
    },
  }
}
