import type { ScenarioPack, ScenarioPackRegistry } from '../pack-ports.ts'
import type { UserSessionConnector } from '../ports.ts'
import type { SecretVault } from '../security/vault.ts'
import type { ErasureReport } from '../storage/source-erasure.ts'
import {
  type ConnectorAccount, type ConnectorManifest, type ConnectorSetup, ConnectorSetupError, type ConnectorSetupResult,
} from './manifest.ts'

export interface ConnectorListing {
  readonly manifest: ConnectorManifest
  /** The owning pack is active in this Core process. */
  readonly enabled: boolean
  readonly account: ConnectorAccount | null
  /** Connection needs owner input through submit(). Otherwise enabling the pack connects it. */
  readonly interactive: boolean
  /** Declared sources currently running in this process. */
  readonly activeSources: readonly string[]
}

export interface ConnectorChange {
  readonly result: ConnectorSetupResult | null
  /** Credentials or pack choice changed; running sources pick them up after a Core restart. */
  readonly restartRequired: boolean
  /** Per-source erasure reports from disconnect. */
  readonly erased?: Readonly<Record<string, ErasureReport>>
}

export interface ConnectorSetupServiceDeps {
  readonly registry: ScenarioPackRegistry
  readonly vault?: SecretVault
  readonly activeConnectors: () => Readonly<Record<string, UserSessionConnector>>
  /** Forget what a source contributed (events, derived rows, loops, empty clues). */
  readonly eraseSource?: (sourceId: string) => ErasureReport
}

/** Connect and disconnect marketplace connectors. Holds in-progress logins for this process. */
export class ConnectorSetupService {
  private readonly deps: ConnectorSetupServiceDeps
  private readonly setups = new Map<string, ConnectorSetup | null>()

  constructor(deps: ConnectorSetupServiceDeps) {
    this.deps = deps
  }

  private manifests(): readonly ConnectorManifest[] {
    return this.deps.registry.catalog?.connectorManifests ?? []
  }

  private manifest(id: string): ConnectorManifest {
    const found = this.manifests().find(m => m.id === id)
    if (!found) throw new ConnectorSetupError(404, 'Unknown connector')
    return found
  }

  private vault(): SecretVault {
    if (!this.deps.vault) throw new ConnectorSetupError(503, 'The secret vault is unavailable on this host')
    return this.deps.vault
  }

  /** Setup objects keep login state between requests, so one instance serves every request. */
  private setup(manifest: ConnectorManifest): ConnectorSetup | null {
    if (!this.setups.has(manifest.id)) {
      const pack: ScenarioPack | null | undefined = this.deps.registry.get(manifest.packId) ?? this.deps.registry.loadBuiltin(manifest.packId)
      this.setups.set(manifest.id, pack?.connectorSetups?.find(s => s.connectorId === manifest.id) ?? null)
    }
    return this.setups.get(manifest.id) ?? null
  }

  list(): ConnectorListing[] {
    const active = this.deps.activeConnectors()
    return this.manifests().map(manifest => {
      const setup = this.setup(manifest)
      let account: ConnectorAccount | null = null
      try { account = setup && this.deps.vault ? setup.account(this.deps.vault) : null } catch { account = null }
      return {
        manifest, enabled: Boolean(this.deps.registry.get(manifest.packId)), account, interactive: Boolean(setup),
        activeSources: manifest.sourceIds.filter(id => Boolean(active[id])),
      }
    })
  }

  private async enablePack(manifest: ConnectorManifest): Promise<boolean> {
    const runtime = this.deps.registry.runtime
    if (!runtime) throw new ConnectorSetupError(503, 'Pack runtime is unavailable on this host')
    const changed = await runtime.change(manifest.packId, 'enable')
    const active = this.deps.activeConnectors()
    return Boolean(changed.restartRequired) || manifest.sourceIds.some(id => !active[id])
  }

  async submit(id: string, input: unknown, signal?: AbortSignal): Promise<ConnectorChange> {
    const manifest = this.manifest(id)
    const setup = this.setup(manifest)
    if (!setup) return { result: null, restartRequired: await this.enablePack(manifest) }
    const result = await setup.submit(input, { vault: this.vault(), ...(signal ? { signal } : {}) })
    if (result.state !== 'connected') return { result, restartRequired: false }
    await this.enablePack(manifest)
    return { result, restartRequired: true }
  }

  async disconnect(id: string): Promise<ConnectorChange> {
    const manifest = this.manifest(id)
    const active = this.deps.activeConnectors()
    for (const source of manifest.sourceIds) await active[source]?.revoke()
    const vault = this.vault()
    await this.setup(manifest)?.disconnect({ vault })
    for (const secret of manifest.auth.secrets) vault.deleteSecret(secret.vaultKey)
    const erased: Record<string, ErasureReport> = {}
    if (this.deps.eraseSource) for (const source of manifest.sourceIds) erased[source] = this.deps.eraseSource(source)
    let restartRequired = manifest.sourceIds.some(source => Boolean(active[source]))
    if (manifest.packScope === 'dedicated' && this.deps.registry.get(manifest.packId)) {
      const runtime = this.deps.registry.runtime
      if (!runtime) throw new ConnectorSetupError(503, 'Pack runtime is unavailable on this host')
      restartRequired = Boolean((await runtime.change(manifest.packId, 'disable')).restartRequired) || restartRequired
    }
    return { result: null, restartRequired, ...(this.deps.eraseSource ? { erased } : {}) }
  }
}
