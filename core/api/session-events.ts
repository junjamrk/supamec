import { createHash } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { latestChiefMessage } from '../sessions/chief-messages.ts'
import { observeArchive } from '../sessions/archive.ts'
import { sessionDirectory } from '../sessions/providers.ts'
import { sessionMessageDigests, sessionStreams } from '../sessions/streams.ts'
import { sseFrame } from './contract.ts'
import type { SuperAgentApiDeps } from './context.ts'
import type { ApiEvent } from './schemas.ts'

// Owner-only hints. An event never carries a cached message, path or authorization grant.
export class SessionEvents {
  private readonly subscribers = new Set<ServerResponse>()
  private readonly deps: SuperAgentApiDeps
  private readonly owner: string | undefined
  private last?: Map<string, string>
  private messages = new Map<string, string>()
  private archive?: ReturnType<typeof observeArchive>
  private watch?: NodeJS.Timeout
  private timer?: NodeJS.Timeout
  private dirty = false
  private pending?: Promise<void>

  constructor(deps: SuperAgentApiDeps, owner?: string) {
    this.deps = deps
    this.owner = owner
  }

  subscribe(res: ServerResponse): void {
    this.subscribers.add(res)
    res.once('close', () => {
      this.subscribers.delete(res)
      if (!this.subscribers.size) this.reset()
    })
    const owner = this.owner
    if (this.subscribers.size !== 1 || !owner) return
    try {
      // Capture the transcript before the first async ledger read can race a withdrawal.
      this.archive = observeArchive(this.deps.store)
      const seeds = sessionStreams(this.deps.store, owner, this.deps.sourceService)
      this.messages = this.archive.read(() => sessionMessageDigests(this.deps.store, owner, seeds, this.messages))
    } catch {
      res.destroy()
      return
    }
    this.watch = setInterval(() => {
      try {
        if (this.archive?.changed()) this.invalidate()
      } catch {
        this.invalidate()
      }
    }, 1000).unref()
    this.invalidate(0)
  }

  private reset() {
    clearTimeout(this.timer)
    clearInterval(this.watch)
    this.timer = undefined
    this.archive?.close()
    this.archive = undefined
    this.last = undefined
    this.messages.clear()
  }

  invalidate(delay = 40): void {
    if (!this.owner || !this.subscribers.size) return
    this.dirty = true
    if (this.timer || this.pending) return
    const owner = this.owner
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.dirty = false
      if (!this.subscribers.size) return
      this.pending = this.refresh(owner).catch(() => {
        // Preserve the previous view through transient read errors.
        this.dirty = true
      }).finally(() => {
        this.pending = undefined
        if (this.dirty) this.invalidate(250)
      })
    }, delay).unref()
  }

  private async refresh(owner: string): Promise<void> {
    const archive = this.archive
    if (!archive) return
    const directory = await sessionDirectory(this.deps, owner)
    if (this.archive !== archive) return
    const rows = directory.list()
    const streams = rows.flatMap(row => {
      const seed = directory.get(row.id)?.seed
      return seed && 'streams' in seed ? [seed] : []
    })
    const stopped = this.deps.outboundGate?.getStop(owner).stopped
    const next = new Map(rows.map(row => {
      // A pause is visible at the top of every workspace even when no card changed.
      const value = row.kind === 'superagent'
        ? [row, stopped, latestChiefMessage(this.deps.store.rawDb, owner).revision]
        : [row, directory.get(row.id)?.seed.pendingObligations]
      return [row.id, createHash('sha256').update(JSON.stringify(value)).digest('hex')]
    }))
    const messages = archive.read(changed => sessionMessageDigests(this.deps.store, owner, streams, this.messages, changed))
    for (const [id, digest] of next) {
      if ((this.last && this.last.get(id) !== digest) || this.messages.get(id) !== messages.get(id)) {
        this.publish({ type: 'session.updated', data: { id } })
      }
    }
    for (const id of (this.last ?? this.messages).keys()) {
      if (!next.has(id)) this.publish({ type: 'session.removed', data: { id } })
    }
    this.last = next
    this.messages = messages
  }

  /** Whether an open client would receive an alert now. */
  get listening(): boolean { return [...this.subscribers].some(res => !res.destroyed && !res.writableEnded) }

  /** How many open clients were handed the alert. Zero means the owner has not been told. */
  alert(owner: string, data: Extract<ApiEvent, { type: 'session.alert' }>['data']): number {
    return owner && owner === this.owner ? this.publish({ type: 'session.alert', data }) : 0
  }

  private publish(event: ApiEvent): number {
    const frame = sseFrame(event)
    let delivered = 0
    for (const res of this.subscribers) {
      if (res.destroyed || res.writableEnded || !res.write(frame)) res.destroy()
      else delivered++
    }
    return delivered
  }

  async close(): Promise<void> {
    for (const res of this.subscribers) res.end()
    this.subscribers.clear()
    this.reset()
    await this.pending
  }
}
