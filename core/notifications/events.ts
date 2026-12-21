import type { ServerResponse } from 'node:http'
import { sseFrame, type RouteEvent } from '../api/contract.ts'
import type { streamNotificationEvents } from '../api/routes/personal.contract.ts'

const frame = (event: RouteEvent<typeof streamNotificationEvents>) => sseFrame(event)
const readyFrame = frame({ type: 'ready', data: null })
const changedFrame = frame({ type: 'inbox.changed', data: null })

/** Hints only. The authenticated inbox page performs the current evidence checks. */
export class InboxEvents {
  private readonly onChange?: (owner: string) => void

  constructor(onChange?: (owner: string) => void) { this.onChange = onChange }

  private clients = new Map<ServerResponse, string>()
  private heartbeat?: NodeJS.Timeout
  private closed = false

  subscribe(owner: string, res: ServerResponse) {
    if (this.closed) {
      res.writeHead(503, { 'Cache-Control': 'no-store' }).end()
      return
    }
    if (res.destroyed || res.writableEnded) return
    res.once('close', () => this.remove(res))
    res.once('error', () => { this.remove(res); res.destroy() })
    this.clients.set(res, owner)
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'private, no-store', 'X-Accel-Buffering': 'no' })
    this.heartbeat ??= setInterval(() => {
      for (const client of this.clients.keys()) this.write(client, ': keepalive\n\n')
    }, 20_000).unref()
    this.write(res, readyFrame)
  }

  private remove(res: ServerResponse) {
    this.clients.delete(res)
    if (!this.clients.size) {
      clearInterval(this.heartbeat)
      this.heartbeat = undefined
    }
  }

  private write(res: ServerResponse, frame: string) {
    try {
      if (!res.destroyed && !res.writableEnded && res.write(frame)) return
    } catch { /* A disconnected peer must not interrupt another owner's scheduler. */ }
    this.remove(res)
    res.destroy()
  }

  changed(owner: string) {
    this.onChange?.(owner)
    for (const [res, subscriber] of this.clients) {
      if (subscriber === owner) this.write(res, changedFrame)
    }
  }

  close() {
    this.closed = true
    clearInterval(this.heartbeat)
    this.heartbeat = undefined
    for (const res of this.clients.keys()) res.end()
    this.clients.clear()
  }
}
