import { explicitlyConfigured } from '../../../optional-messaging.ts'
import { createFeishuCommands } from '../../adapters/commands.ts'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { loadAccountClient, type Lark } from './transport.ts'
import type {
  Change,
  Clock,
  ReadSlots,
  Runner,
  Link,
  Op,
  OutboundConnector,
  Page,
  Probe,
  Ref,
  UserSessionConnector,
  WriteResult,
} from '../../../../core/sdk/index.ts'
import type { PackRuntimeConnectorContext, PackRuntimeConnectorResult } from '../../../types.ts'
import { FeishuReadConnector, type FeedClient, type FeedLease } from './connector.ts'
import { readTransport, acquireAccountFeed } from './transport.ts'
import {
  createEchoHub,
  createLarkCliFallbackClient,
  createLarkCliWriteTransport,
  FeishuWriter,
  type EchoHub,
  type FeishuWriteTransport,
} from './write.ts'
import {
  buildFeishuRuntimeConnectors,
  type FeishuCliTransport,
  type BuildFeishuRuntimeConnectorsOptions,
} from '../feishu-cli/connector.ts'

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

/** LarkAgentX keeps the default account in LARKX_HOME itself and others under accounts/<id>. */
export function hasLocalLarkxRuntime(settings: Pick<LarkxRuntimeSettings, 'account' | 'home' | 'python'>): boolean {
  const accountDir = settings.account === 'default' ? settings.home : join(settings.home, 'accounts', settings.account)
  const pythonFound = !settings.python.includes('/') || existsSync(settings.python)
  return existsSync(join(accountDir, 'credentials.json')) && pythonFound
}

/**
 * Lazy LarkAgentX (`larkx`) read connector supporting real-time push via `watch()`.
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
    initialHistoryMs: 90 * 86_400_000,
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
    async streams(cursor, allHistory): Promise<Page<Ref>> {
      const reader: UserSessionConnector = await ensureInner()
      return reader.streams(cursor, allHistory)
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
    async confirmHead(stream: Ref, row: Change, to: string, owner: Ref, version: string): Promise<boolean> {
      if (revoked) return false
      try {
        const conn = await ensureInner()
        return typeof conn.confirmHead === 'function' ? await conn.confirmHead(stream, row, to, owner, version) : false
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
      client.close?.()
    },
  }
}

export type LarkxStreamTransport = FeedClient

export interface StreamingFeishuConnectorOptions extends LarkxRuntimeSettings {
  transport?: LarkxStreamTransport
  fallbackCli?: UserSessionConnector
}

/**
 * Streaming Feishu read connector (`larkx` push + backfill) with fail-closed
 * failover to a verified `feishu-cli` `UserSessionConnector` when `larkx` is offline.
 */
export function createStreamingFeishuConnector(
  options: StreamingFeishuConnectorOptions,
): UserSessionConnector {
  const primary = createLazyLarkxReadConnector({
    ...options,
    ...(options.transport ? { client: options.transport } : {}),
  })
  const fallback = options.fallbackCli
  let revoked = false

  return {
    archiveAccess: 'private',
    watchResume: primary.watchResume,
    initialHistoryMs: primary.initialHistoryMs,
    async me() {
      if (revoked) throw new Error('Feishu streaming source revoked')
      try {
        return await primary.me()
      } catch (err) {
        if (fallback && !revoked) {
          return await fallback.me()
        }
        throw err
      }
    },
    async status(): Promise<{ link: Link }> {
      if (revoked) return { link: 'revoked' }
      const primaryStatus = await primary.status()
      if (primaryStatus.link === 'online' || primaryStatus.link === 'degraded') {
        return primaryStatus
      }
      if (fallback) {
        const fbStatus = await fallback.status()
        if (fbStatus.link === 'online' || fbStatus.link === 'degraded') {
          return { link: 'degraded' }
        }
      }
      return primaryStatus
    },
    async streams(cursor, allHistory): Promise<Page<Ref>> {
      try {
        return await primary.streams(cursor, allHistory)
      } catch (err) {
        if (fallback && !revoked) {
          return await fallback.streams(cursor, allHistory)
        }
        throw err
      }
    },
    async participant(ref: Ref) {
      return (await primary.participant?.(ref)) ?? (await fallback?.participant?.(ref)) ?? null
    },
    async conversation(ref: Ref) {
      return (await primary.conversation?.(ref)) ?? (await fallback?.conversation?.(ref)) ?? null
    },
    async resolve(ref: Ref) {
      return (await primary.resolve(ref)) ?? (await fallback?.resolve(ref)) ?? null
    },
    async probe(ref: Ref): Promise<Probe> {
      if (revoked) return { live: 'none', history: 'none', actions: {} }
      const primaryProbe = await primary.probe(ref)
      if (primaryProbe.live !== 'none' || primaryProbe.history !== 'none') {
        return primaryProbe
      }
      if (fallback) {
        return await fallback.probe(ref)
      }
      return primaryProbe
    },
    async backfill(ref: Ref, from: string, to: string, page?: string) {
      try {
        const res = await primary.backfill(ref, from, to, page)
        if (res.items.length === 0 && res.gaps.length > 0 && fallback && !revoked) {
          const fbRes = await fallback.backfill(ref, from, to, page)
          if (fbRes.items.length > 0 || fbRes.gaps.length === 0) return fbRes
        }
        return res
      } catch (err) {
        if (fallback && !revoked) {
          return await fallback.backfill(ref, from, to, page)
        }
        throw err
      }
    },
    async *watch(cursor?: string, signal?: AbortSignal): AsyncGenerator<Change> {
      if (revoked || signal?.aborted) return
      if (primary.watch) {
        yield* primary.watch(cursor, signal)
      }
    },
    async write(target: Ref, op: Op, idempotencyKey: string, grant: string): Promise<WriteResult> {
      if (revoked) return { state: 'denied' }
      const res = await primary.write(target, op, idempotencyKey, grant)
      if (res.state === 'unsupported' && fallback) {
        return await fallback.write(target, op, idempotencyKey, grant)
      }
      return res
    },
    async reconcile(idempotencyKey: string): Promise<WriteResult> {
      const res = await primary.reconcile(idempotencyKey)
      if (res.state === 'unknown' && fallback) {
        return await fallback.reconcile(idempotencyKey)
      }
      return res
    },
    async revoke() {
      revoked = true
      await primary.revoke?.()
      await fallback?.revoke?.()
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
 * LarkAgentX transport for host-authorized delivery with a minimum 3000ms jitter.
 * Starts the LarkAgentX bridge only if an approved write actually routes here.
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
          : await loadAccountClient({ account: options.account, home: options.home, python: options.python })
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

export function buildFeishuPackRuntimeConnectors(
  ctx: PackRuntimeConnectorContext,
  opts?: { larkxTransport?: LarkxStreamTransport; readSlots?: ReadSlots },
): PackRuntimeConnectorResult | undefined {
  if (ctx.enabledInConfig === false || ctx.connectorConfig?.enabled === false) return undefined
  const cliCfg = (ctx.connectorConfig?.cli && typeof ctx.connectorConfig.cli === 'object'
    ? ctx.connectorConfig.cli
    : undefined) as {
      enabled?: boolean
      tenant?: string
      profile?: string
      appId?: string
      openId?: string
      transport?: FeishuCliTransport
      runner?: BuildFeishuRuntimeConnectorsOptions['runner']
      enablePushStream?: boolean
    } | undefined
  const larkxCfg = (ctx.connectorConfig?.larkx && typeof ctx.connectorConfig.larkx === 'object'
    ? ctx.connectorConfig.larkx
    : undefined) as {
      enabled?: boolean
      tenant?: string
      account?: string
      home?: string
      python?: string
      region?: 'feishu' | 'lark'
      userId?: string
      roomIds?: 'all' | string[]
      transport?: LarkxStreamTransport
      client?: FeedClient
      lease?: FeedLease
    } | undefined
  const larkxTransport = larkxCfg?.transport ?? larkxCfg?.client ?? opts?.larkxTransport
  const shouldCreateCli = explicitlyConfigured(cliCfg, 'cli')
  const shouldCreateLarkx = explicitlyConfigured(larkxCfg, 'larkx') || (larkxCfg?.enabled !== false && Boolean(larkxTransport))
  if (!shouldCreateCli && !shouldCreateLarkx) return undefined

  const commands = createFeishuCommands(opts?.readSlots)
  const readRunner: Runner = (cmd, args) => commands.readCommand(cmd, args, { timeoutMs: 8_000, maxBytes: 2 * 1024 * 1024 })

  const tenant =
    (typeof larkxCfg?.tenant === 'string' && larkxCfg.tenant.trim() ? larkxCfg.tenant.trim() : undefined)
    ?? (typeof cliCfg?.tenant === 'string' && cliCfg.tenant.trim() ? cliCfg.tenant.trim() : undefined)
    ?? ctx.tenant
  const profile = typeof cliCfg?.profile === 'string' && cliCfg.profile.trim() ? cliCfg.profile.trim() : undefined
  const appId = typeof cliCfg?.appId === 'string' && cliCfg.appId.trim() ? cliCfg.appId.trim() : undefined
  const openId = typeof cliCfg?.openId === 'string' && cliCfg.openId.trim() ? cliCfg.openId.trim() : undefined

  const liveWriter = shouldCreateCli && ctx.liveCliMode && ctx.writeEnabled
    ? new FeishuWriter({
        tenant,
        ownerId: openId ?? ctx.owner,
        grantVersion: () => ctx.grantVersion,
        link: () => 'online',
        isRevoked: () => false,
        transport: createLarkCliWriteTransport({ readRunner, ...(profile ? { profile } : {}) }),
        fallback: createLarkCliFallbackClient({
          readRunner,
          ...(profile ? { profile } : {}),
          ...(openId ? { ownerId: openId } : {}),
        }),
        echoHub: { async waitFor() { return null } },
        echoTimeoutMs: 0,
        clock: ctx.clock,
      })
    : undefined

  const account = typeof larkxCfg?.account === 'string' && larkxCfg.account.trim()
    ? larkxCfg.account.trim()
    : (profile ?? 'default')
  const home = typeof larkxCfg?.home === 'string' && larkxCfg.home.trim()
    ? larkxCfg.home.trim()
    : join(homedir(), '.larkx')
  const python = typeof larkxCfg?.python === 'string' && larkxCfg.python.trim()
    ? larkxCfg.python.trim()
    : 'python3'

  const cliConnectors = !shouldCreateCli
    ? {}
    : buildFeishuRuntimeConnectors({
        tenant,
        ...(profile ? { profile } : {}),
        ...(appId ? { appId } : {}),
        ...(openId ? { openId } : {}),
        ...(cliCfg?.transport ? { transport: cliCfg.transport } : {}),
        runner: cliCfg?.runner ?? readRunner,
        ...(liveWriter ? { writer: liveWriter } : {}),
        enablePushStream: cliCfg?.enablePushStream !== false,
        enabled: true,
      })

  const connectors: Record<string, UserSessionConnector> = { ...cliConnectors }
  if (shouldCreateLarkx) {
    connectors['feishu-read'] = createStreamingFeishuConnector({
      tenant,
      account,
      home,
      python,
      ...(larkxCfg?.region ? { region: larkxCfg.region } : {}),
      ...(larkxCfg?.userId ? { userId: larkxCfg.userId } : {}),
      ...(larkxCfg?.roomIds ? { roomIds: larkxCfg.roomIds } : {}),
      ...(larkxTransport ? { transport: larkxTransport } : {}),
      ...(larkxCfg?.lease ? { lease: larkxCfg.lease } : { lease: () => () => {} }),
      ...(cliConnectors['feishu-cli'] ? { fallbackCli: cliConnectors['feishu-cli'] } : {}),
    })
  }
  return {
    connectors,
    ...(liveWriter ? { outboundConnector: liveWriter } : {}),
  }
}
