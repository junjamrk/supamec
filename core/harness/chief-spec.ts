import { createHash } from 'node:crypto'
import type { ProvidersStoreSnapshot } from '../model/router.ts'
import type { AgentSpec } from './agent-spec.ts'
import type { HarnessStore } from './store.ts'

export function chiefSpecId(owner: string): string {
  return 'chief_' + createHash('sha256').update(owner).digest('hex').slice(0, 24)
}

export function isChiefSpec(spec: Pick<AgentSpec, 'owner' | 'specId'>): boolean {
  return spec.specId === chiefSpecId(spec.owner)
}

export function initialChiefModel(store: ProvidersStoreSnapshot | null): string {
  const role = store?.roleBindings?.chief?.primary ?? store?.roleOverrides?.chief
    ?? store?.roleOverrides?.chat ?? store?.roleOverrides?.deep
  if (role) return `${role.providerId}:${role.model}`
  // A saved connection without a role is not authority to use it for the chief.
  const providers = [...(store?.customProviders ?? []), ...(store?.sdkProviders ?? [])].filter(item => !item.revision)
  const providerId = store?.activeProviderId?.trim() || providers.find(p => p.enabled !== false)?.id
  const provider = providers.find(p => p.id === providerId)
  if (provider?.enabled === false) return ''
  const model = store?.activeModel?.trim() || provider?.defaultModel?.trim()
  return providerId && model ? `${providerId}:${model}` : ''
}

export function seedChiefSpec(store: HarnessStore, owner: string, model: string, nowMs: number): AgentSpec {
  const specId = chiefSpecId(owner)
  return store.runInTransaction(() => {
    const existing = store.getAgentSpec(specId, { includeDeleted: true })
    if (existing && existing.owner !== owner) throw new Error('Chief spec belongs to another owner')
    return existing ?? store.upsertAgentSpec({
      specId, owner, name: 'Mec', role: 'chief', runtimeId: 'internal', model: model.trim(),
      sandboxTier: 'seatbelt_ro', workspacePermission: 'read_only', maxSensitivity: 'normal',
      memoryScope: 'work', autonomy: 'ask', nowMs,
    })
  })
}
