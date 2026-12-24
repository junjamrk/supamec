import { z } from 'zod'
import type { SourceDeclaration } from '../contracts/plan-to-nine.ts'
import type { Clock, UserSessionConnector } from '../ports.ts'
import type { SecretVault } from '../security/vault.ts'
import type { ConnectorSetup } from './manifest.ts'

export const sourceId = z.string().regex(/^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$/u).max(57)
const key = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u)
export const sourceDescription = z.object({
  id: sourceId,
  platform: key,
  connectorId: key,
  name: z.string().trim().min(1).max(100),
  identity: z.enum(['owner', 'bot']),
  capabilities: z.object({
    history: z.boolean(), realtime: z.boolean(), send: z.boolean(), media: z.boolean(),
  }).strict(),
  risk: z.object({
    level: z.enum(['low', 'medium', 'high']), note: z.string().trim().min(1).max(1024),
  }).strict(),
  // Only adapters with identical account, room and message references may share an archive.
  archiveAs: key.optional(),
  missingDependency: z.string().regex(/^(?:@[a-z0-9_-]+\/)?[a-z0-9_-]+$/u).max(100).optional(),
  // A send-only adapter may service an archive only on the same platform and verified account.
  deliversFor: z.array(key).max(8).optional(),
  /** F6: Third-party / untrusted sources default to false; built-in owner IM sources may declare true. */
  trusted: z.boolean().optional(),
  /** F7: Per-source local-only privacy switch replacing blanket platform hardcoding. */
  localOnly: z.boolean().optional(),
}).strict()

export type SourceDescription = z.infer<typeof sourceDescription>
export interface SourceContext {
  readonly owner: string
  readonly clock: Clock
  readonly vault: SecretVault
  readonly writeEnabled: boolean
  readonly live: boolean
  readonly config?: Record<string, unknown>
}

export type SourceAdapter = SourceDescription & {
  readonly declaration?: SourceDeclaration
  readonly setup: ConnectorSetup
  connect(context: SourceContext): UserSessionConnector | Promise<UserSessionConnector>
}

export function defineSource(adapter: SourceAdapter): SourceAdapter {
  const { setup, connect, declaration, ...data } = adapter
  const description = sourceDescription.parse(data)
  if (description.deliversFor?.length && (!description.capabilities.send || description.identity !== 'owner')) {
    throw new Error('Only owner senders can deliver for another archive')
  }
  return { ...description, ...(declaration ? { declaration } : {}), setup, connect }
}

export const connectionPhase = z.enum(['available', 'setup', 'connecting', 'connected', 'failed', 'disconnecting'])
export type ConnectionPhase = z.infer<typeof connectionPhase>
/** Chat triage is not running for this source. `model_not_first_party`: the triage model is not first-party and the
 * source's conversations are not marked normal sensitivity, so nothing is sent to it. */
export const sourceTriage = z.object({ state: z.literal('refused'), reason: z.enum(['model_not_first_party']) })
export type SourceTriage = z.infer<typeof sourceTriage>
export type SourceState =
  | { phase: 'available' | 'setup' | 'connecting' | 'disconnecting' }
  | { phase: 'connected'; account: { id: string; label: string } }
  | { phase: 'failed'; reason: 'authorization' | 'transport' | 'account' | 'archive' | 'retirement' }

export type SourceEvent =
  | { type: 'configure' | 'start' | 'stop' | 'retired' }
  | { type: 'ready'; account: { id: string; label: string } }
  | { type: 'error'; reason: Extract<SourceState, { phase: 'failed' }>['reason'] }

export function transitionSource(state: SourceState, event: SourceEvent): SourceState {
  switch (event.type) {
    case 'configure':
      if (state.phase === 'available' || state.phase === 'failed' || state.phase === 'setup') return { phase: 'setup' }
      break
    case 'start':
      if (state.phase === 'available' || state.phase === 'failed' || state.phase === 'setup') return { phase: 'connecting' }
      break
    case 'ready':
      if (state.phase === 'connecting') return { phase: 'connected', account: event.account }
      break
    case 'error': return { phase: 'failed', reason: event.reason }
    case 'stop': return { phase: 'disconnecting' }
    case 'retired':
      if (state.phase === 'disconnecting') return { phase: 'available' }
      break
  }
  throw new Error(`Unexpected source transition ${state.phase} → ${event.type}`)
}
