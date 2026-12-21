import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { bundleId } from '../../core/computer/protocol.ts'
import type { ComputerProvider } from '../../core/computer/provider.ts'
import type { DesktopHost } from '../sources.ts'
import { readerTarget } from './desktop-reader.ts'
import { createDesktopDelivery, type DesktopBinding } from './desktop.ts'
import { nativeId, type DesktopRequest, type Read } from './protocol.ts'
import { installed, readerId, sameScope, type Backend, type Exchange } from './setup.ts'

type DesktopBackend = Extract<Backend, { readerKey: string }>
export type DesktopGuard = (vault: DesktopHost['vault']) => void

const identifier = z.string().min(1).max(256).regex(/^[^\s\p{Cc}\p{Cf}\p{Cs}]+$/u)
const mapping = z.object({
  appId: bundleId,
  fields: z.object({
    accountId: identifier, tenant: identifier.optional(), roomId: identifier, replyTo: identifier,
    editor: identifier, send: identifier, messageId: identifier, messageText: identifier,
  }).strict().refine(fields => new Set(Object.values(fields)).size === Object.keys(fields).length),
}).strict()
const mappings = {
  'wechat.desktop': mapping,
  'wecom.desktop': mapping.refine(value => value.fields.tenant !== undefined),
}

function requireBinding(ok: unknown): asserts ok {
  if (!ok) throw new Error('Desktop binding unavailable.')
}

export function createHostDelivery(host: DesktopHost, exchange: Exchange) {
  async function perform(backend: DesktopBackend, request: DesktopRequest, signal: AbortSignal, guard?: DesktopGuard) {
    signal.throwIfAborted()
    const { source } = backend
    requireBinding(source === request.source && Object.hasOwn(host.mappings, source))
    const config = mappings[source].parse(host.mappings[source])
    const readerSource = readerId(source)
    const reader = installed(host.vault, readerSource)
    requireBinding(reader && 'endpoint' in reader.backend && reader.key === backend.readerKey)
    requireBinding(guard || request.op === 'session')
    const allowed = (appId: string) => {
      if (guard) guard(host.vault)
      else requireBinding(isDeepStrictEqual(installed(host.vault, readerSource), reader))
      return appId === config.appId && host.allowed(appId) === true && isDeepStrictEqual(host.mappings[source], config)
    }

    const read: Read = async (command, abort = signal) => {
      requireBinding(allowed(config.appId) && sameScope(command.scope, reader.scope))
      const result = await exchange(reader.backend, command, abort)
      requireBinding(allowed(config.appId))
      return result
    }
    const binding: DesktopBinding = {
      ...config, read, journal: host.journal,
      async session(abort) {
        const scope = await exchange(reader.backend, { op: 'session' }, abort)
        requireBinding(sameScope(scope, reader.scope))
        return scope
      },
    }

    // Delivery checks identity on session. Verify the room from that same observation before accepting it.
    let roomId: string | undefined
    const provider: ComputerProvider = request.op === 'session' ? {
      close: () => host.provider.close(),
      async execute(appId, action, abort) {
        const view = await host.provider.execute(appId, action, abort)
        const rooms = view.elements.filter(item => item.identifier === config.fields.roomId)
        const [room] = rooms
        requireBinding(rooms.length === 1 && room?.role === 'AXStaticText' &&
          Number.isSafeInteger(room.index) && room.index >= 0)
        roomId = nativeId.parse(room.value)
        return view
      },
    } : host.provider
    const deliver = createDesktopDelivery(provider, allowed, { [source]: binding })
    const response = await deliver(request, signal)
    if (request.op === 'session') requireBinding(roomId && await readerTarget(read, reader.scope, roomId, signal))
    return response
  }

  // Both sources share one provider. Keep each observation and its dependent inputs together.
  let ready = Promise.resolve()
  return (...args: Parameters<typeof perform>) => {
    const result = ready.then(() => perform(...args))
    ready = result.then(() => {}, () => {})
    return result
  }
}
