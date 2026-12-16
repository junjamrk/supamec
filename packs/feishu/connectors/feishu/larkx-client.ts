import { spawn } from 'node:child_process'
import type { Socket } from 'node:net'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { sanitizeChildEnv } from '../../../../core/sdk/index.ts'
import type { Lark } from './transport.ts'

/** Runs the user's own LarkAgentX install; SupaMec ships only this bridge script. */
export const LARKX_BRIDGE_PATH = fileURLToPath(new URL('./larkx_bridge.py', import.meta.url))

export interface LarkxBridgeSettings {
  account: string
  home: string
  python: string
}

export class LarkxBridgeError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'LarkxBridgeError'
    this.code = code
  }
}

type LiveEvent = { chatId: string; messageId: string; position: number }
type Reply = { id: number; ok: boolean; result?: unknown; error?: string; message?: string }
type Push = { event: 'message'; chatId: string; messageId: string; position: number } | { event: 'listen_end'; error: string | null }

/** Single-consumer queue that ends cleanly or with an error. */
class EventQueue {
  private items: LiveEvent[] = []
  private waiting?: { resolve: (r: IteratorResult<LiveEvent>) => void; reject: (e: Error) => void }
  private ended?: { error?: Error }
  push(item: LiveEvent) {
    if (this.ended) return
    if (this.waiting) { this.waiting.resolve({ value: item, done: false }); this.waiting = undefined } else this.items.push(item)
  }
  end(error?: Error) {
    if (this.ended) return
    this.ended = error ? { error } : {}
    if (!this.waiting) return
    if (error) this.waiting.reject(error); else this.waiting.resolve({ value: undefined, done: true })
    this.waiting = undefined
  }
  next(): Promise<IteratorResult<LiveEvent>> {
    const item = this.items.shift()
    if (item) return Promise.resolve({ value: item, done: false })
    if (this.ended) return this.ended.error ? Promise.reject(this.ended.error) : Promise.resolve({ value: undefined, done: true })
    return new Promise((resolve, reject) => { this.waiting = { resolve, reject } })
  }
}

const STDERR_TAIL_LINES = 20

/**
 * `Lark` over a long-lived `larkx_bridge.py` process. The process starts on first use,
 * and any exit fails pending calls and the live stream; the next call starts a new one.
 * An idle bridge does not keep the host process alive.
 */
export function createLarkxBridgeClient(settings: LarkxBridgeSettings): Lark & { close(): void } {
  let child: ReturnType<typeof spawn> | undefined
  let nextId = 1
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  let live: EventQueue | undefined
  let stderrTail: string[] = []

  function failAll(error: Error) {
    for (const call of pending.values()) call.reject(error)
    pending.clear()
    live?.end(error)
  }

  function holdWhileBusy() {
    if (!child) return
    const busy = pending.size > 0 || live !== undefined
    for (const handle of [child, child.stdout as Socket | null, child.stderr as Socket | null]) {
      if (busy) handle?.ref()
      else handle?.unref()
    }
  }

  function start() {
    const proc = spawn(settings.python, ['-u', LARKX_BRIDGE_PATH, '--account', settings.account], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: sanitizeChildEnv({
        runtimeId: 'larkx-bridge',
        extraEnv: { LARKX_HOME: settings.home, PYTHONIOENCODING: 'utf-8' },
      }),
    })
    child = proc
    stderrTail = []
    createInterface({ input: proc.stderr! }).on('line', line => {
      stderrTail.push(line)
      if (stderrTail.length > STDERR_TAIL_LINES) stderrTail.shift()
    })
    createInterface({ input: proc.stdout! }).on('line', line => {
      let message: Reply | Push
      try { message = JSON.parse(line) } catch { return }
      if ('event' in message) {
        if (message.event === 'message') {
          live?.push({ chatId: message.chatId, messageId: message.messageId, position: message.position })
        } else {
          live?.end(message.error ? new LarkxBridgeError('listen_closed', `Feishu listener stopped: ${message.error}`) : undefined)
        }
        return
      }
      const call = pending.get(message.id)
      if (!call) return
      pending.delete(message.id)
      holdWhileBusy()
      if (message.ok) call.resolve(message.result)
      else call.reject(new LarkxBridgeError(message.error ?? 'bridge_error', message.message ?? 'LarkAgentX bridge error'))
    })
    const exited = (detail: string) => {
      if (child !== proc) return
      child = undefined
      const tail = stderrTail.join('\n').trim()
      failAll(new LarkxBridgeError('bridge_exited', tail ? `${detail}\n${tail}` : detail))
    }
    proc.on('error', error => exited(`LarkAgentX bridge could not start: ${error.message}`))
    proc.on('exit', (code, signal) => exited(`LarkAgentX bridge exited (${signal ?? code})`))
    proc.stdin!.on('error', () => {})
    return proc
  }

  function call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const proc = child ?? start()
    const id = nextId++
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
      holdWhileBusy()
      proc.stdin!.write(JSON.stringify({ id, method, params }) + '\n')
    })
  }

  return {
    me: () => call('me'),
    chats: options => call('chats', { limit: options.limit }),
    history: (chatId, range) => call('history', {
      chatId,
      count: range.count ?? 1,
      ...(range.start !== undefined ? { start: range.start } : {}),
    }),
    messages: (chatId, range) => call('messages', { chatId, limit: range.limit }),
    send: (chatId, body, options) => call('send', { chatId, body, options: options ?? {} }),
    reply: (chatId, parentId, body, options) => call('reply', { chatId, parentId, body, options: options ?? {} }),
    recall: messageId => call('recall', { messageId }),
    async *listen({ signal }) {
      if (live) throw new LarkxBridgeError('busy', 'A Feishu listener is already running')
      const queue = new EventQueue()
      live = queue
      const stop = () => queue.end()
      signal.addEventListener('abort', stop, { once: true })
      try {
        if (signal.aborted) return
        await call('listen')
        for (;;) {
          const next = await queue.next()
          if (next.done) return
          yield next.value
        }
      } finally {
        signal.removeEventListener('abort', stop)
        if (live === queue) live = undefined
        if (child) call('unlisten').catch(() => {})
        holdWhileBusy()
      }
    },
    close() {
      const proc = child
      child = undefined
      failAll(new LarkxBridgeError('closed', 'LarkAgentX bridge closed'))
      proc?.stdin?.end()
      proc?.kill()
    },
  }
}
