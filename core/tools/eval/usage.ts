import { createMainConfigSchema, readCoreMainConfig } from '../../bootstrap/main-config.ts'
import { createModelRouter, type LogicalRole } from '../../model/router.ts'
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
    const ledger = new UsageLedger({ db: store.rawDb, owner: config.owner, now: Date.now, timeZone: config.timeZone })
    const programs = new ProgramDirectory({
      isolated:process.env.MEC_NETWORK_DISABLED === '1', bundled:process.env.MEC_BUNDLED_CORE === '1',
      stateDir: paths.stateDir, overrides:config.runtime.programPaths, reconcile:() => {},
    })
    await programs.refresh()
    const access = new ProviderAccess(paths.stateDir, new ProviderKeychain(paths.stateDir))
    const router = createModelRouter({
      getPrograms:() => programs, secretFor:access.get, hasSecret:access.has,
      ...options, stateDir: paths.stateDir, getUsage: () => ledger,
      maxDailyCalls: config.gateway.maxDailyCalls, maxDailyTokens: config.gateway.maxDailyTokens,
    })
    return await evaluate({
      model: router.model,
      generate: req => router.generateStructured({ ...req, usageContext: { origin: 'owner', purpose: 'evaluation' } }),
    })
  } finally {
    store.close()
  }
}
