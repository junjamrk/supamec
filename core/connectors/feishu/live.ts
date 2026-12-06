import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createLark, type Lark } from '@byted/lark-chat-ops'
import type { Clock } from '../../clock.ts'
import type { Change, Op, Ref } from '../../domain.ts'
import type { OutboundConnector } from '../../outbound/gate.ts'
import type { Link, Page, Probe, UserSessionConnector, WriteResult } from '../../ports.ts'
import { FeishuReadConnector, type FeedClient, type FeedLease } from './connector.ts'
import { acquireAccountFeed, readTransport } from './transport.ts'
import { createEchoHub, FeishuWriter, type EchoHub, type FeishuWriteTransport } from './write.ts'

export interface LarkxRuntimeSettings {
  tenant: string
  account: string
  home: string
  python: string
  region?: 'feishu' | 'lark'
  userId?: string
  roomIds?: 'all' | string[]
  botIds?: readonly string[]
  client?: FeedClient
  lease?: FeedLease
  echoHub?: EchoHub
}

export function hasLocalLarkxRuntime(settings: Pick<LarkxRuntimeSettings, 'account' | 'home' | 'python'>): boolean {
  const credPath = join(settings.home, 'accounts', settings.account, 'credentials.json')
  return existsSync(credPath) && existsSync(settings.python)
}

/**
 * Lazy `@byted/lark-chat-ops` (`larkx`) read connector supporting real-time push via `watch()`.
 * Hydrates `userId` and `region` on demand from `sdk.me()` and degrades fail-closed to `offline`
 * if credentials are unavailable, logged out, or another Core holds the feed lease.
 */
export function createLazyLarkxReadConnector(settings: LarkxRuntimeSettings): UserSessionConnector {
  const client: FeedClient = settings.client ?? readTransport({
    account: settings.account,
    home: settings.home,
    python: settings.python,
  })
  const lease: FeedLease = settings.lease ?? acquireAccountFeed
  let inner: FeishuReadConnector | null = null
  let revoked = false
  let hydrating: Promise<FeishuReadConnector> | null = null

  async function ensureInner(): Promise<FeishuReadConnector> {
    if (revoked) throw new Error('Feishu larkx source revoked')
    if (inner) return inner
    if (!hydrating) {
      hydrating = (async () => {
        let region = settings.region
        let userId = settings.userId
        if (!region || !userId) {
          const me = await client.me()
          if (revoked) {
            throw new Error('Feishu larkx source revoked')
          }
          if (!me.hasLogin || !me.userId || !/^[1-9]\d*$/u.test(me.userId)) {
            throw new Error('Feishu larkx account is not logged in')
          }
          region = me.region
          userId = me.userId
        }
        if (revoked) {
          throw new Error('Feishu larkx source revoked')
        }
        const roomIds: 'all' | [string, ...string[]] =
          Array.isArray(settings.roomIds) && settings.roomIds.length > 0
            ? [settings.roomIds[0]!, ...settings.roomIds.slice(1)]
            : 'all'
        const created = new FeishuReadConnector(
          settings.tenant,
          { account: settings.account, region, userId, roomIds },
          client,
          lease,
          settings.botIds ?? [],
        )
        if (revoked) {
          await created.revoke()
          throw new Error('Feishu larkx source revoked')
        }
        inner = created
        return inner
      })().finally(() => {
        hydrating = null
      })
    }
    return hydrating
  }

  return {
    archiveAccess: 'private',
    watchResume: 'history',
    initialHistoryMs: 14 * 86_400_000,
    async me() {
      return (await ensureInner()).me()
    },
    async status(): Promise<{ link: Link }> {
      if (revoked) return { link: 'revoked' }
      try {
        return await (await ensureInner()).status()
      } catch {
        return { link: 'offline' }
      }
    },
    async streams(cursor?: string): Promise<Page<Ref>> {
      return (await ensureInner()).streams(cursor)
    },
    async participant(ref: Ref) {
      return inner ? inner.participant(ref) : null
    },
    async conversation(ref: Ref) {
      return inner ? inner.conversation(ref) : null
    },
    async resolve(ref: Ref) {
      return inner ? inner.resolve(ref) : null
    },
    async probe(ref: Ref): Promise<Probe> {
      if (revoked) return { live: 'none', history: 'none', actions: {} }
      try {
        return await (await ensureInner()).probe(ref)
      } catch {
        return { live: 'none', history: 'none', actions: {} }
      }
    },
    async backfill(ref: Ref, from: string, to: string, page?: string) {
      return (await ensureInner()).backfill(ref, from, to, page)
    },
    async historyHead(stream: Ref, sessionOwner: Ref, grantVersion: string): Promise<number | null> {
      if (revoked) return null
      try {
        const conn = await ensureInner()
        return typeof conn.historyHead === 'function'
          ? await conn.historyHead(stream, sessionOwner, grantVersion)
          : null
      } catch {
        return null
      }
    },
    async verifyHistoryWindow(
      stream: Ref,
      owner: Ref,
      version: string,
      first: number,
      last: number,
      matches: (row: Change) => boolean,
    ): Promise<boolean> {
      if (revoked) return false
      try {
        const conn = await ensureInner()
        return typeof conn.verifyHistoryWindow === 'function'
          ? await conn.verifyHistoryWindow(stream, owner, version, first, last, matches)
          : false
      } catch {
        return false
      }
    },
    async confirmMessages(expectedOwner: Ref, rows: readonly Change[]): Promise<Set<Ref>> {
      if (revoked) return new Set()
      try {
        const conn = await ensureInner()
        return typeof conn.confirmMessages === 'function'
          ? await conn.confirmMessages(expectedOwner, rows)
          : new Set()
      } catch {
        return new Set()
      }
    },
    async *watch(cursor?: string, signal?: AbortSignal): AsyncGenerator<Change> {
      if (revoked || signal?.aborted) return
      let conn: FeishuReadConnector
      try {
        conn = await ensureInner()
      } catch {
        return
      }
      for await (const change of conn.watch(cursor, signal)) {
        settings.echoHub?.push(change)
        yield change
      }
    },
    async write(_target: Ref, _op: Op, _idempotencyKey: string, _grant: string): Promise<WriteResult> {
      return { state: 'unsupported' }
    },
    async reconcile(): Promise<WriteResult> {
      return { state: 'unknown' }
    },
    async revoke() {
      revoked = true
      await inner?.revoke()
    },
  }
}

export function createLarkxWriteTransport(sdk: Pick<Lark, 'send' | 'reply' | 'recall' | 'messages'>): FeishuWriteTransport {
  return {
    async send(chatId, body, sendOpts) {
      const mentions = sendOpts.mentions?.map(userId => ({ userId, name: userId }))
      const receipt = await sdk.send(chatId, { markdown: body.markdown }, mentions?.length ? { mentions } : undefined)
      return { messageId: receipt.messageId }
    },
    async reply(chatId, messageId, body, replyOpts) {
      const mentions = replyOpts.mentions?.map(userId => ({ userId, name: userId }))
      const receipt = await sdk.reply(chatId, messageId, { markdown: body.markdown }, {
        ...(replyOpts.inThread !== undefined ? { inThread: replyOpts.inThread } : {}),
        ...(mentions?.length ? { mentions } : {}),
      })
      return { messageId: receipt.messageId }
    },
    async recall(_chatId, messageId) {
      await sdk.recall(messageId)
      return { messageId, recalled: true }
    },
    async messages(chatId, msgOpts) {
      const rows = await sdk.messages(chatId, { limit: msgOpts.limit })
      return rows.map(row => ({
        messageId: row.msg_id,
        chatId: row.chat_id,
        authorId: row.sender_id,
        text: row.content,
      }))
    },
  }
}

/**
 * Opt-in `larkx` outbound connector gated behind `allowLarkxAutoSend` (`>= 3000ms` jitter).
 * Lazy-hydrates the `@byted/lark-chat-ops` SDK only if an approved write actually routes here.
 */
export function createLazyLarkxOutboundConnector(options: {
  tenant: string
  ownerId: string
  account: string
  home: string
  python: string
  grantVersion: () => string
  clock: Clock
  echoHub?: EchoHub
  sdkFactory?: () => Pick<Lark, 'me' | 'send' | 'reply' | 'recall' | 'messages'>
}): OutboundConnector {
  let writer: FeishuWriter | null = null
  let hydratingWriter: Promise<FeishuWriter> | null = null
  const echoHub = options.echoHub ?? createEchoHub()

  async function ensureWriter(): Promise<FeishuWriter> {
    if (writer) return writer
    if (!hydratingWriter) {
      hydratingWriter = (async () => {
        const sdk = options.sdkFactory
          ? options.sdkFactory()
          : createLark({ account: options.account, home: options.home, python: options.python })
        const me = await sdk.me()
        if (!me.hasLogin || !me.userId) {
          throw new Error('Feishu larkx outbound session is offline')
        }
        writer = new FeishuWriter({
          tenant: options.tenant,
          ownerId: me.userId || options.ownerId,
          grantVersion: options.grantVersion,
          link: () => 'online',
          isRevoked: () => false,
          transport: createLarkxWriteTransport(sdk),
          echoHub,
          clock: options.clock,
          echoTimeoutMs: 0,
        })
        return writer
      })().finally(() => {
        hydratingWriter = null
      })
    }
    return hydratingWriter
  }

  return {
    async write(target, op, idempotencyKey, grant) {
      try {
        const w = await ensureWriter()
        return await w.write(target, op, idempotencyKey, grant)
      } catch {
        return { state: 'unsupported' }
      }
    },
    async reconcile(idempotencyKey) {
      try {
        const w = await ensureWriter()
        return await w.reconcile(idempotencyKey)
      } catch {
        return { state: 'unknown' }
      }
    },
  }
}
