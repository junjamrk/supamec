// Adapted from Cindy packages/lizi-im/src/createIM.ts (TransportDrain).
// Copyright 2026 XD Inc. Apache-2.0, see third_party/cindy/LICENSE and NOTICE.
// Modified to bind one owner installation to a scoped channel and drain pending deliveries before revocation.
import { createHash } from 'node:crypto'
import { parseRef, type Change, type Ref } from '../domain.ts'
import type { OutboundChannelRouter } from '../outbound/router.ts'
import type { ChannelWriter } from '../pack-ports.ts'
import type { Clock, Probe, UserSessionConnector } from '../ports.ts'
import type { SourceAdapter } from './source-adapter.ts'
import { ConnectorSetupError } from './manifest.ts'

export interface Link {
  adapter: SourceAdapter
  connector: UserSessionConnector
  member: Ref
  version: string
  installation: string
  writable: boolean
}

const headLookaheadMs = 86_400_000
const channelId = (link: Link) => 'source.' + link.adapter.id
const grantFor = (link: Link, target: Ref) => 'source:' + createHash('sha256')
  .update(JSON.stringify([link.adapter.id, link.installation, link.member, link.version, target])).digest('hex')

export class SourceDelivery {
  private readonly tasks = new Set<Promise<unknown>>()
  private readonly link: Link
  private readonly clock: Clock
  private readonly router?: OutboundChannelRouter
  private readonly writer: ChannelWriter
  private active = true

  constructor(link: Link, clock: Clock, router?: OutboundChannelRouter) {
    this.link = link
    this.clock = clock
    this.router = router
    const channel = channelId(link)
    if (router?.hasWriter(channel)) throw new Error('Source channel in use')
    this.writer = {
      channelId: channel,
      autoSendDelayMs: target => link.connector.autoSendDelayMs?.(target) ?? 0,
      write: async (intent, grant, automaticAudience, canWrite) => {
        const { op, idempotencyKey: key } = intent
        if (!this.active || !op || !key || (op.kind !== 'send' && op.kind !== 'reply')) return { state: 'denied' }
        const target = intent.target as Ref
        if (!grant || grant !== grantFor(link, target)) return { state: 'denied' }
        return this.track(this.verify(target).then(ok => ok && this.active && (!canWrite || canWrite())
          ? link.connector.write(target, op, key, link.version, automaticAudience, canWrite)
          : { state: 'denied' as const }))
      },
      reconcile: async (key, sent) => {
        if (!sent) return this.active ? this.track(link.connector.reconcile(key)) : { state: 'unknown' }
        // Another account or installation cannot say what this one sent.
        if (!this.active || sent.grant !== grantFor(link, sent.target)) throw new Error('Source cannot answer for this message')
        return this.track(link.connector.reconcile(key, { ...sent, grant: link.version }))
      },
    }
    if (link.writable) router?.registerWriter(this.writer, { kind: 'im', isRiskChannel: link.adapter.risk.level === 'high' })
  }

  private track<T>(task: Promise<T>): Promise<T> {
    this.tasks.add(task)
    const done = () => this.tasks.delete(task)
    void task.then(done, done)
    return task
  }

  private async verify(target: Ref, audience = false): Promise<Probe | undefined> {
    const { adapter, connector, version, member, writable } = this.link
    if (!writable || adapter.identity !== 'owner' || !adapter.capabilities.send) return
    const room = parseRef(target)
    if (room.kind !== 'conversation' || room.platform !== adapter.platform || room.tenant !== parseRef(member).tenant) return
    const current = await connector.me()
    if (!this.active || current.owner !== member || current.grantVersion !== version) return
    const probe = await connector.probe(target, { audience })
    if (this.active && probe.actions.send === 'user') return probe
  }

  matches(target: Ref, channel: string, grant: string) {
    return this.active && this.link.writable && this.writer.channelId === channel &&
      this.router?.getWriter(channel) === this.writer && grantFor(this.link, target) === grant
  }

  async route(target: Ref) {
    const current = this.active && this.link.writable && this.router?.getWriter(this.writer.channelId) === this.writer
      ? await this.track(this.verify(target, true)) : undefined
    if (!current) {
      throw new ConnectorSetupError(403, 'Delivery unavailable for this account and conversation')
    }
    const { connector, member } = this.link
    const confirmMessage = async (row: Change, automaticAudience?: readonly Ref[]) => {
      if (!this.active || row.stream !== target || !connector.confirmMessages ||
          (row.thread && current.actions.reply !== 'user')) return false
      const visible = await this.track(connector.confirmMessages(member, [row], automaticAudience))
      return this.active && visible.has(row.id)
    }
    // 无人看着就发出之前，由来源本身证明这条之后没有更新的消息。读不到就当读不出，由调用方降为询问。
    // 窗口上界留一天余量：来源给出的时刻可能略微领先本机时钟，少读一条就会误判。
    const confirmHead = async (row: Change) => {
      const to = new Date(this.clock.now().getTime() + headLookaheadMs).toISOString()
      if (!this.active || row.stream !== target || to < row.occurredAt) return false
      // 按位置或按线程取历史的来源，翻窗口答不出这个问题，由它自己回答。
      if (connector.confirmHead) {
        const confirmed = await this.track(connector.confirmHead(target, row, to, member, this.link.version))
        return this.active && confirmed
      }
      const { items, next, gaps } = await this.track(connector.backfill(target, row.occurredAt, to))
      // 来源自己标出的缺口就是「这段没读全」，不能用来证明后面没有更新的消息。
      return this.active && !next && !gaps.length && items.length > 0 && items.every(item => item.id === row.id)
    }
    return {
      sendChannel: this.writer.channelId, grantVersion: grantFor(this.link, target), groupMembers: current.groupMembers,
      outsideMembers: current.outsideMembers, confirmHead,
      ...(connector.threadReplies && { confirmMessage }),
    }
  }

  async retire() {
    this.active = false
    if (this.router?.getWriter(this.writer.channelId) === this.writer) this.router.unregisterWriter(this.writer.channelId)
    while (this.tasks.size) await Promise.allSettled([...this.tasks])
  }
}
