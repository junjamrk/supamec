import { InboxSourceRuntime, resolveInboxSourceRuntime } from '../connectors/inbox-runtime.ts'
import { ItemReader } from '../connectors/item-reader.ts'
import type { ChatWorker } from '../derive/chat-worker.ts'
import type { UserSessionConnector } from '../ports.ts'
import type { Store } from '../storage/store.ts'
import type { EngineOptions, PersonalWorkerOptions } from './types.ts'

/** Connect the owner's inbox worker to whoever reads: conversations for connected accounts, items for declared sources. */
export function bindInboxArrivals({ options, config, owner, store, runtimeConnectors, chats }: {
  options: EngineOptions
  config: PersonalWorkerOptions | undefined
  owner: string
  store: Store
  runtimeConnectors: Record<string, UserSessionConnector>
  chats: ChatWorker | undefined
}): InboxSourceRuntime {
  const nowMs = () => options.clock.now().getTime()
  const onError = (err: unknown) => config?.onError?.(err)
  const vault = options.security?.vault
  const runtime = resolveInboxSourceRuntime(
    store.context.services as unknown as Record<string, unknown>,
    () => new InboxSourceRuntime({ db: store.rawDb, owner, loopLedger: store.openLoops, clock: options.clock, onError }),
    { ...(vault ? { vault } : {}), onError },
  )
  const items = new ItemReader({ store, registry: runtime.registry, matters: runtime.matterLedger, nowMs })
  return runtime.configure({
    onItem: entry => items.arrive(entry),
    onArrival: (receipt, entry) => {
      // A source is mounted a moment after its first messages are stored, and after every restart.
      if (!runtimeConnectors[receipt.connector] && nowMs() - entry.receivedAtMs < 3_600_000) {
        return { state: 'later', reason: 'source_not_mounted' }
      }
      const reason = chats?.consider(receipt, entry.receivedAtMs)
      return !reason ? { state: 'silent', reason: 'no_reader' }
        : { state: reason === 'briefing' || reason === 'gone' ? 'silent' : 'woke', reason }
    },
  })
}
