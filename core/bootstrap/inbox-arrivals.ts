import { registerChiefToolsInRegistry } from '../chief/tools.ts'
import { createRegisterMcpSourceTool } from '../connectors/mcp-source.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import type { UnifiedToolPlane } from '../tools/registry.ts'
import { InboxSourceRuntime, resolveInboxSourceRuntime } from '../connectors/inbox-runtime.ts'
import { ItemReader } from '../connectors/item-reader.ts'
import { SourceStore } from '../connectors/source-store.ts'
import type { ChatWorker } from '../derive/chat-worker.ts'
import type { UserSessionConnector } from '../ports.ts'
import type { InboxEntry, SourceReceipt } from '../connectors/inbox-types.ts'
import type { Store } from '../storage/store.ts'
import type { EngineOptions, PersonalWorkerOptions } from './types.ts'

/** Connect the owner's inbox worker to whoever reads: conversations for connected accounts, items for declared sources. */
export function bindInboxArrivals({ options, config, owner, store, runtimeConnectors, chats, mounting }: {
  options: EngineOptions
  config: PersonalWorkerOptions | undefined
  owner: string
  store: Store
  runtimeConnectors: Record<string, UserSessionConnector>
  chats: ChatWorker | undefined
  /** The source is going through its history for the first time in this run, and its conversations are not known yet. */
  mounting: (connector: string) => boolean
}): InboxSourceRuntime {
  const nowMs = () => options.clock.now().getTime()
  const onError = (err: unknown) => config?.onError?.(err)
  const vault = options.security?.vault
  const runtime = resolveInboxSourceRuntime(
    store.context.services,
    () => new InboxSourceRuntime({ db: store.rawDb, owner, clock: options.clock, onError }),
    { ...(vault ? { vault } : {}), onError },
  )
  const items = new ItemReader({ store, registry: runtime.registry, matters: runtime.matterLedger, nowMs })
  const installed = new SourceStore(store.rawDb, owner)
  // A source is mounted a moment after its first messages are stored, and after every restart. What arrived live waits
  // for it: read now, it would have no conversation, and read later without this it would look like history.
  const awaitsSource = ({ connector, live }: SourceReceipt, entry: InboxEntry) => {
    if (runtimeConnectors[connector]) return live && mounting(connector)
    const active = live && installed.get(entry.sourceId)
    return !!active && !active.retiring || nowMs() - entry.receivedAtMs < 3_600_000
  }
  return runtime.configure({
    onItem: entry => items.arrive(entry),
    onArrival: (receipt, entry) => {
      if (awaitsSource(receipt, entry)) return { state: 'later', reason: 'source_not_mounted' }
      const reason = chats?.consider(receipt, entry.receivedAtMs)
      return !reason ? { state: 'silent', reason: 'no_reader' }
        : { state: reason === 'briefing' || reason === 'gone' ? 'silent' : 'woke', reason }
    },
  })
}

/** The chief may propose a source. Only the owner can approve it. */
export function registerInboxTools({ store, options, config, owner, policyGate, toolPlane }: {
  store: Store
  options: EngineOptions
  config: PersonalWorkerOptions | undefined
  owner: string
  policyGate: UnifiedPolicyGate
  toolPlane: UnifiedToolPlane
}) {
  const inboxRuntime = resolveInboxSourceRuntime(
    store.context.services,
    () => new InboxSourceRuntime({
      db: store.rawDb,
      owner,
      ...(options.security?.vault ? { vault: options.security.vault } : {}),
      clock: options.clock,
      onError: err => config?.onError?.(err),
    }),
    options.security?.vault ? { vault: options.security.vault } : undefined,
  )
  if (!toolPlane.has('source_register_mcp')) {
    const mcpSourceTool = createRegisterMcpSourceTool(owner, inboxRuntime.registry)
    registerChiefToolsInRegistry(toolPlane, [mcpSourceTool], () => ({
      owner,
      store,
      clock: options.clock,
      origin: 'agent_inferred',
      maxSensitivity: 'normal',
      policyGate,
    }))
  }
  return inboxRuntime
}
