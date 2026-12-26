import type { ProviderConnections } from '../model/provider-connections.ts'
import { isSensitivityPermitted, type ProviderCeiling } from '../harness/schema.ts'
import type { Store } from '../storage/store.ts'

/**
 * The most private text a model may be given. A model on this Mac may read everything; one elsewhere may read
 * chats, but nothing marked `l4`, which includes every source the owner keeps on this Mac.
 */
export function readCeiling(local: boolean): ProviderCeiling {
  return local ? 'l4' : 'unknown'
}

/** What a connected agent may read: as much as a reader at the same address, once the owner enabled that agent. */
export function agentReadCeiling(
  connections: Pick<ProviderConnections, 'ownerEnabled' | 'onThisMac'> | undefined, runtimeId: string,
): ProviderCeiling {
  return runtimeId.startsWith('acp:') && connections?.ownerEnabled(runtimeId) ? readCeiling(connections.onThisMac(runtimeId)) : 'normal'
}

/** What an agent session may read now. Turning the agent off counts at once, also in a turn that is running. */
export function sessionReadCeiling(store: Store, sessionId: string | undefined): ProviderCeiling {
  const session = sessionId ? store.harness.getSession(sessionId) : null
  if (!session) return 'normal'
  const ceiling = agentReadCeiling(store.context.services.connections, session.runtimeId)
  return isSensitivityPermitted(ceiling, session.providerCeiling) ? ceiling : session.providerCeiling
}
