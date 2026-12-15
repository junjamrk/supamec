import { createHash } from 'node:crypto'
import type { Change, Clock, Link, Probe, Ref, WriteResult } from '../../../../core/sdk/index.ts'
import type { FeishuFallbackClient } from './fallback.ts'

export const defaultEchoTimeoutMs = 10_000
export const defaultEchoBufferLimit = 256
export const readbackLimit = 20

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

export type MessagePending = { kind: 'message', chatId: string, receiptId?: string }
export type RecallPending = { kind: 'recall', chatId: string, targetMessageId: string, receiptId?: string }
export type ReactPending = { kind: 'react', chatId: string, targetMessageId: string, emoji: string }
export type MarkReadPending = { kind: 'markRead', chatId: string, targetMessageId: string }
export type FallbackPending = { kind: 'fallback', openChatId: string, receiptId?: string }

export type PendingRecord = MessagePending | RecallPending | ReactPending | MarkReadPending | FallbackPending

export type WriteEntry =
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
