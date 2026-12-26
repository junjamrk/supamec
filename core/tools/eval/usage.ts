import { createMainConfigSchema, readCoreMainConfig } from '../../bootstrap/main-config.ts'
import type { LogicalRole } from '../../model/provider-settings.ts'
import { ProviderConnections } from '../../model/provider-connections.ts'
import { readingAgentPort } from '../../reading/agent-structured.ts'
import { ReadingModels } from '../../reading/models.ts'
import { ProgramDirectory } from '../../runtime/programs.ts'
import { ProviderAccess } from '../../model/provider-access.ts'
import { ProviderKeychain } from '../../model/provider-keychain.ts'
import { UsageLedger } from '../../model/usage.ts'
import type { ModelPort } from '../../ports.ts'
import { expandHome, resolveMecPaths } from '../../storage/paths.ts'
import { Store } from '../../storage/store.ts'

/** A CLI evaluation is an explicit owner request even when testing a background role. */
export async function withEvaluationModel<T>(
  options: { stateDir?: string; role: LogicalRole; model?: string },
  evaluate: (model: ModelPort) => Promise<T>,
): Promise<T> {
  const paths = resolveMecPaths({ stateDir: options.stateDir })
  const config = readCoreMainConfig(createMainConfigSchema([]), paths.configPath)
  const store = new Store(config.dbPath ? expandHome(config.dbPath) : paths.dbPath)
  try {
    // Recovery belongs to the daemon. It may be making calls in parallel.
    const ledger = new UsageLedger({ db: store.rawDb, owner: config.owner, now: Date.now, timeZone: config.timeZone, budget: config.gateway })
    const programs = new ProgramDirectory({
      isolated:process.env.MEC_NETWORK_DISABLED === '1', bundled:process.env.MEC_BUNDLED_CORE === '1',
      stateDir: paths.stateDir, overrides:config.runtime.programPaths, reconcile:() => {},
    })
    await programs.refresh()
    const access = new ProviderAccess(paths.stateDir, new ProviderKeychain(paths.stateDir))
    store.context.services.programs = programs
    const connections = new ProviderConnections({ stateDir: paths.stateDir, store, owner: config.owner, now: Date.now, access })
    const state = connections.state()
    const chosen = options.role === 'chief' ? state.thinking : connections.selection()
    const requested = options.model
    const match = requested && state.providers.find(p => requested.startsWith(p.id + '/') || requested.startsWith(p.id + ':'))
    const choice = match ? { kind: 'provider' as const, id: match.id, model: requested!.slice(match.id.length + 1) }
      : chosen && { ...chosen, model: requested ?? chosen.model }
    if (!choice) throw new Error('Connect an agent for this role before evaluating it.')
    const reader = new ReadingModels({ connections, programs, ledger, choice })
    try {
      if (!reader.available()) throw new Error('The selected agent or model is unavailable.')
      const agent = readingAgentPort(() => reader)
      return await evaluate({
        model: agent.model,
        generate: req => agent.generate({ ...req, usageContext: { origin: 'owner', purpose: 'evaluation' } }),
      })
    } finally { reader.close() }
  } finally {
    store.close()
  }
}
