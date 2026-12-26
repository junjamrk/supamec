import { createHmac } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import {
  ConnectorSetupError, defineSource, parseRef, sha256Hex, type SourceAdapter, type SourceContext,
  type UserSessionConnector, type WriteResult,
} from '../../core/sdk/index.ts'
import type { DesktopHost } from '../sources.ts'
import { createArchive, localRefs } from './archive.ts'
import type { createHostDelivery, DesktopGuard } from './host.ts'
import {
  nativeId, results, sameTarget, scopeSchema, sourceIds, text, type Command, type Delivery, type Destination,
  type LocalSourceOptions as LocalOptions, type Read, type Result, type SourceId,
} from './protocol.ts'
import {
  connectorId, installed, padRisk, readerId, sameScope, setupFor, type Backend, type Installation,
} from './setup.ts'

export type { DesktopRequest, DesktopResponse, LocalComputerUse } from './protocol.ts'
export type LocalSourceOptions = LocalOptions & { desktopHost?: DesktopHost }

function requireLocal(ok: unknown): asserts ok {
  if (!ok) throw new Error('Local IM source unavailable.')
}

async function readJson(response: Response, url: string, token: string, signal: AbortSignal): Promise<unknown> {
  const limit = 4 * 1024 * 1024
  requireLocal(response.status === 200 && !response.redirected && (!response.url || response.url === url) &&
    /^application\/json(?:;\s*charset=utf-8)?$/iu.test(response.headers.get('content-type') ?? '') &&
    Number(response.headers.get('content-length') ?? 0) <= limit && response.body)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      requireLocal(size <= limit)
      chunks.push(value)
    }
  } finally { await reader.cancel().catch(() => undefined) }
  const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  requireLocal(!JSON.stringify(data).includes(token))
  return data
}

function createExchange({ fetch, computerUse, desktopHost }: LocalSourceOptions) {
  let hosted: Promise<ReturnType<typeof createHostDelivery>> | undefined
  return async function exchange<C extends Command>(
    backend: Backend, command: C, parent?: AbortSignal, guard?: DesktopGuard,
  ): Promise<Result<C['op']>> {
    const timeout = AbortSignal.timeout(command.op === 'events' ? 35_000 : 15_000)
    const signal = parent ? AbortSignal.any([parent, timeout]) : timeout
    const { source } = backend
    try {
      signal.throwIfAborted()
      let data: unknown
      if ('endpoint' in backend) {
        requireLocal(fetch)
        const { port, token } = backend.endpoint
        const url = 'http://127.0.0.1:' + port + '/supamec/local-im/v1'
        const response = await fetch(url, {
          method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({ source, ...command }), signal,
        })
        data = await readJson(response, url, token, signal)
      } else {
        const action: Command = command
        if (action.op !== 'session' && action.op !== 'resolve' && action.op !== 'write' && action.op !== 'receipt') {
          throw new Error('Unsupported desktop operation.')
        }
        const request = structuredClone({ source: backend.source, ...action })
        if (computerUse) data = await computerUse(request, signal)
        else {
          requireLocal(desktopHost)
          hosted ??= import('./host.ts').then(module => module.createHostDelivery(desktopHost, exchange))
          const deliver = await hosted
          data = await deliver(backend, request, signal, guard)
        }
      }
      signal.throwIfAborted()
      const envelope = z.object({ source: z.literal(source), op: z.literal(command.op), result: z.unknown() }).strict()
      if ('scope' in command) {
        const response = envelope.extend({ scope: scopeSchema }).parse(data)
        requireLocal(sameScope(command.scope, response.scope))
        return results[command.op].parse(response.result)
      }
      return results[command.op].parse(envelope.parse(data).result)
    } catch { throw new Error('Local IM gateway unavailable or inconsistent.') }
  }
}

const outgoing = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('send'), text, mentions: z.tuple([]).optional() }).strict(),
  z.object({
    kind: z.literal('reply'), text, target: z.string().min(1).max(2048),
    inThread: z.literal(false).optional(), mentions: z.tuple([]).optional(),
  }).strict(),
])
const replyId = z.tuple([nativeId, nativeId, nativeId])

function binding(key: string, request: Omit<Delivery, 'binding'>) {
  const { target, text, replyTo, idempotencyKey, grantVersion } = request
  return createHmac('sha256', key).update(JSON.stringify([
    grantVersion, idempotencyKey, target.kind, target.roomId, target.kind === 'dm' ? target.peerId : null, replyTo, text,
  ])).digest('hex')
}

async function connect(
  source: SourceId, ctx: SourceContext, exchange: ReturnType<typeof createExchange>,
): Promise<UserSessionConnector> {
  requireLocal(ctx.live && ctx.owner.trim())
  const { vault, owner, clock } = ctx
  const open = (id: SourceId) => {
    const installation = installed(vault, id)
    requireLocal(installation)
    return installation
  }
  const sender = open(source)
  const mode = 'readerKey' in sender.backend ? 'desktop' : source === 'wechat.pad' ? 'pad' : 'reader'
  const reader = mode === 'desktop' ? open(readerId(source)) : sender
  const platform = source.startsWith('wechat.') ? 'wechat' : 'wecom'
  const refs = localRefs(platform, sender.scope)
  const stop = new AbortController()
  const writable = mode !== 'reader' && ctx.writeEnabled === true
  const grantVersion = 'local-im-v1:' + sha256Hex(JSON.stringify([source, owner, sender, reader.key, writable]))
  const current = () => {
    if (stop.signal.aborted || !ctx.live || ctx.owner !== owner ||
        !isDeepStrictEqual(installed(vault, source), sender) ||
        (reader !== sender && !isDeepStrictEqual(installed(vault, readerId(source)), reader))) {
      stop.abort()
      throw new Error('Local IM authorization revoked.')
    }
  }
  async function run<C extends Command>(install: Installation, command: C, signal = stop.signal): Promise<Result<C['op']>> {
    current()
    const result = await exchange(install.backend, command, signal, hostVault => {
      current()
      requireLocal(vault === hostVault && (command.op !== 'write' || (writable && ctx.writeEnabled === true)))
    })
    current()
    return result
  }
  let verifiedAt = clock.now().toISOString()
  async function me() {
    const since = clock.now().toISOString()
    for (const install of new Set([reader, sender])) {
      if (!sameScope(install.scope, await run(install, { op: 'session' }))) {
        stop.abort()
        throw new Error('Local IM account changed.')
      }
    }
    verifiedAt = since
    return { owner: refs.owner, grantVersion }
  }
  await me()
  const read: Read = (command, signal) => run(reader, command, signal)
  const { archive, target, refresh } = await createArchive({
    refs, read, current, grantVersion, stop: stop.signal, mode, scope: reader.scope, since: () => verifiedAt,
  })
  const { scope } = sender
  const attempts = new Map<string, string>()

  async function mapped(destination: Destination) {
    const actual = await run(sender, { op: 'resolve', scope, target: destination })
    return sameTarget(actual, destination)
  }

  async function readBack(idempotencyKey: string, expected?: string, messageId?: string): Promise<WriteResult> {
    const row = await run(sender, { op: 'receipt', scope, idempotencyKey, grantVersion })
    if (!row || row.idempotencyKey !== idempotencyKey || row.grantVersion !== grantVersion ||
        row.sender !== scope.accountId || (messageId && row.messageId !== messageId) ||
        (expected && expected !== row.binding) || row.binding !== binding(sender.key, row) ||
        !sameTarget(target(refs.stream(row.target.roomId)), row.target)) return { state: 'unknown' }
    await me()
    const receipt = refs.message(row.target.roomId, row.messageId)
    return { state: 'confirmed', receipt, evidence: { kind: 'read_back', reference: receipt, version: row.version } }
  }

  return {
    ...archive, me, archiveAccess: 'private', ownerDeliveryEnabled: writable,
    ...(mode === 'pad' ? { deliveryMode: 'push', watchResume: 'history' } : { deliveryMode: 'poll', pollIntervalMs: 30_000 }),
    async status() {
      try { await me(); return { link: 'online' } }
      catch { return { link: stop.signal.aborted ? 'revoked' : 'offline' } }
    },
    async probe(ref) {
      current()
      if (mode === 'desktop' && !target(ref)) await refresh()
      const destination = target(ref)
      if (!destination) return { live: 'none', history: 'none', actions: {} }
      const send = writable && ctx.writeEnabled && await mapped(destination).catch(() => false)
      current()
      return {
        live: mode === 'pad' ? 'push' : mode === 'desktop' ? 'none' : 'poll',
        history: mode === 'desktop' ? 'none' : 'range',
        actions: send ? { send: 'user', reply: 'user' } : {},
      }
    },
    async write(ref, op, idempotencyKey, grant, _audience, canWrite) {
      if (mode === 'reader') return { state: 'unsupported' }
      if (!writable || !ctx.writeEnabled || grant !== grantVersion || !nativeId.safeParse(idempotencyKey).success) {
        return { state: 'denied' }
      }
      const parsed = outgoing.safeParse(op)
      if (!parsed.success) return { state: 'unsupported' }
      const destination = target(ref)
      if (!destination) return { state: 'denied' }
      let submitted = false
      try {
        const { data } = parsed
        let replyTo: string | undefined
        if (data.kind === 'reply') {
          const [account, room, id] = replyId.parse(JSON.parse(parseRef(data.target).nativeId))
          if (account !== scope.accountId || room !== destination.roomId || refs.message(room, id) !== data.target) {
            return { state: 'denied' }
          }
          replyTo = id
        }
        await me()
        await refresh()
        if (!sameTarget(target(ref), destination) || !await mapped(destination)) return { state: 'denied' }
        const draft = { target: destination, text: data.text, ...(replyTo && { replyTo }), idempotencyKey, grantVersion }
        const proof = binding(sender.key, draft)
        const prior = attempts.get(idempotencyKey)
        if (prior && prior !== proof) return { state: 'denied' }
        if (prior) return await readBack(idempotencyKey, proof).catch((): WriteResult => ({ state: 'unknown' }))
        current()
        if (!ctx.writeEnabled || canWrite?.() === false) return { state: 'denied' }
        attempts.set(idempotencyKey, proof)
        submitted = true
        const result = await run(sender, { op: 'write', scope, delivery: { ...draft, binding: proof } })
        if (!result.accepted) return { state: 'denied' }
        return await readBack(idempotencyKey, proof, result.messageId)
      } catch { return { state: submitted ? 'unknown' : 'denied' } }
    },
    // The gateway or the desktop journal keeps the receipt under this key, so a restart changes nothing here.
    async reconcile(idempotencyKey, sent) {
      if (mode === 'reader') return { state: 'unsupported' }
      if (!nativeId.safeParse(idempotencyKey).success) return { state: 'unknown' }
      try {
        await me()
        return await readBack(idempotencyKey, attempts.get(idempotencyKey))
      } catch (error) {
        if (sent) throw error
        return { state: 'unknown' }
      }
    },
    async revoke() { stop.abort(); attempts.clear() },
  }
}

export function createLocalSources(options: LocalSourceOptions = {}): SourceAdapter[] {
  const exchange = createExchange(options)
  return sourceIds.options.map(id => {
    const platform = id.startsWith('wechat.') ? 'wechat' : 'wecom'
    const desktop = id.endsWith('.desktop')
    const pad = id === 'wechat.pad'
    const setup = setupFor(id, exchange)
    const host = desktop && !options.computerUse ? options.desktopHost : undefined
    function checkVault(vault: SourceContext['vault']) {
      if (host && vault !== host.vault) throw new ConnectorSetupError(403, 'Desktop authorization unavailable.')
    }
    return defineSource({
      id, platform, connectorId: connectorId(id), identity: 'owner',
      name: (platform === 'wechat' ? 'WeChat' : 'WeCom') + (desktop ? ' Desktop' : pad ? ' Pad' : ' Reader'),
      capabilities: { history: !desktop, realtime: pad, send: desktop || pad, media: !desktop },
      ...(pad ? { archiveAs: connectorId(readerId(id)) } : {}),
      ...(desktop ? { deliversFor: [connectorId(readerId(id))] } : {}),
      risk: pad ? { level: 'high', note: padRisk } : {
        level: 'low', note: desktop ? 'Desktop delivery depends on verified account and target access. UI changes can interrupt delivery.'
          : 'Local records can be incomplete after upgrades. Deleted or unavailable history and media cannot be restored.',
      },
      setup: host ? {
        ...setup,
        account: vault => vault === host.vault ? setup.account(vault) : null,
        async submit(input, ctx) { checkVault(ctx.vault); return setup.submit(input, ctx) },
        async disconnect(ctx) { checkVault(ctx.vault); return setup.disconnect(ctx) },
      } : setup,
      async connect(ctx) {
        checkVault(ctx.vault)
        return connect(id, ctx, exchange)
      },
    })
  })
}
